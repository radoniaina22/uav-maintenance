// Trafic vu depuis le cockpit Pilotage (application GCS) : autres vols du drone port (table live_flights)
// rapportés à la position GPS réelle de notre drone. Distance, gisement, écart d'altitude, rapprochement
// (point de plus courte distance si les deux drones gardent cap et vitesse) et niveau d'alerte.
// Décision utilisateur (2026-12-05) : alerte trafic dès 10 km.
import type { LiveFlight } from './types';
import type { CkLevel } from '../components/cockpit/instruments';

/** ambre : un autre drone en vol à moins de 10 km */
export const TRAFFIC_WARN_KM = 10;
/** rouge : à moins de 3 km et à moins de 100 m d'altitude (ou altitude inconnue) */
export const TRAFFIC_DANGER_KM = 3;
export const TRAFFIC_DANGER_ALT_M = 100;
/** position sans mise à jour depuis plus d'une minute : affichée, mais plus d'alerte (signal perdu) */
export const TRAFFIC_FRESH_S = 60;
/** rapprochement annoncé s'il a lieu dans les 15 prochaines minutes */
const CPA_HORIZON_S = 15 * 60;

export interface OwnState {
  lat: number;
  lon: number;
  /** altitude relative au décollage (m) */
  alt: number | null;
  /** route (°) et vitesse sol (m/s) ; null au sol */
  track: number | null;
  speed: number | null;
}

export interface TrafficItem {
  f: LiveFlight;
  /** secondes depuis la dernière position reçue */
  ageS: number;
  distKm: number | null;
  /** gisement depuis notre drone (°, vrai) */
  bearing: number | null;
  /** altitude de l'autre − la nôtre (m) */
  dAlt: number | null;
  /** vitesse de rapprochement (m/s, positive = la distance diminue) */
  closingMs: number | null;
  /** plus courte distance prévue (km) et dans combien de secondes, si elle est à venir */
  cpa: { km: number; inS: number } | null;
  level: CkLevel | null;
  /** position GPS réelle (application GCS) ou position recalée sur le plan (Planification) */
  gps: boolean;
}

const RAD = Math.PI / 180;
/** coordonnées locales en km (plan tangent, suffisant à quelques dizaines de km) */
export function toLocalKm(lat0: number, lon0: number, lat: number, lon: number): { x: number; y: number } {
  return { x: (lon - lon0) * 111.32 * Math.cos(lat0 * RAD), y: (lat - lat0) * 110.57 };
}
const velocity = (track: number | null, speed: number | null) =>
  track == null || speed == null ? { x: 0, y: 0 } : { x: speed * Math.sin(track * RAD), y: speed * Math.cos(track * RAD) };

export const isAirborne = (f: LiveFlight) => f.status === 'vol';

export function trafficItems(others: LiveFlight[], own: OwnState | null, now = Date.now()): TrafficItem[] {
  const items = others.map((f): TrafficItem => {
    const ageS = Math.max(0, (now - Date.parse(f.updated_at)) / 1000);
    const gps = f.source === 'gps';
    if (!own || f.lat == null || f.lon == null) {
      return { f, ageS, distKm: null, bearing: null, dAlt: null, closingMs: null, cpa: null, level: null, gps };
    }
    const p = toLocalKm(own.lat, own.lon, f.lat, f.lon);
    const distKm = Math.hypot(p.x, p.y);
    const bearing = (Math.atan2(p.x, p.y) / RAD + 360) % 360;
    const dAlt = f.altitude_m != null && own.alt != null ? f.altitude_m - own.alt : null;
    // mouvement relatif (m/s) : l'autre drone par rapport au nôtre
    const vo = velocity(own.track, own.speed);
    const vf = isAirborne(f) ? velocity(f.heading_deg, f.ground_speed_ms) : { x: 0, y: 0 };
    const rv = { x: vf.x - vo.x, y: vf.y - vo.y };
    const rm = { x: p.x * 1000, y: p.y * 1000 };
    const d = Math.max(1, Math.hypot(rm.x, rm.y));
    const closingMs = -(rm.x * rv.x + rm.y * rv.y) / d;
    const v2 = rv.x * rv.x + rv.y * rv.y;
    const tCpa = v2 > 0.01 ? -(rm.x * rv.x + rm.y * rv.y) / v2 : null;
    const cpa = tCpa != null && tCpa > 0 && tCpa < CPA_HORIZON_S
      ? { km: Math.hypot(rm.x + rv.x * tCpa, rm.y + rv.y * tCpa) / 1000, inS: tCpa }
      : null;
    let level: CkLevel | null = null;
    if (isAirborne(f) && ageS <= TRAFFIC_FRESH_S) {
      const altClose = dAlt == null || Math.abs(dAlt) < TRAFFIC_DANGER_ALT_M;
      level = distKm < TRAFFIC_DANGER_KM && altClose ? 'danger' : distKm < TRAFFIC_WARN_KM ? 'warn' : 'ok';
    }
    return { f, ageS, distKm, bearing, dAlt, closingMs, cpa, level, gps };
  });
  const rank = (l: CkLevel | null) => (l === 'danger' ? 0 : l === 'warn' ? 1 : l === 'ok' ? 2 : 3);
  return items.sort((a, b) => rank(a.level) - rank(b.level) || (a.distKm ?? 1e9) - (b.distKm ?? 1e9));
}

export const worstTraffic = (items: TrafficItem[]): CkLevel | null =>
  items.some((i) => i.level === 'danger') ? 'danger' : items.some((i) => i.level === 'warn') ? 'warn' : items.some((i) => i.level === 'ok') ? 'ok' : null;

/** points cardinaux en français, pour l'affichage et la voix */
const DIRS = ['nord', 'nord-est', 'est', 'sud-est', 'sud', 'sud-ouest', 'ouest', 'nord-ouest'];
const DIRS_SHORT = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
export const dirWord = (deg: number) => DIRS[Math.round(((deg % 360) + 360) % 360 / 45) % 8];
/** « au nord-est », « à l'est », « à l'ouest » */
export const atDir = (deg: number) => { const w = dirWord(deg); return w === 'est' || w === 'ouest' ? `à l'${w}` : `au ${w}`; };
export const dirShort = (deg: number) => DIRS_SHORT[Math.round(((deg % 360) + 360) % 360 / 45) % 8];

/** phrase de l'annonce vocale (« Trafic : MAL2 à 8 kilomètres au nord-est, 30 mètres plus haut, se rapproche. ») */
export function trafficSpeech(i: TrafficItem): string {
  const nf = (v: number, d = 0) => new Intl.NumberFormat('fr-FR', { maximumFractionDigits: d }).format(v);
  const code = i.f.drone_code.replace(/\./g, ' point ');
  const dist = i.distKm == null ? '' : i.distKm >= 1 ? ` à ${nf(i.distKm, i.distKm < 5 ? 1 : 0)} kilomètre${i.distKm >= 2 ? 's' : ''}` : ` à ${nf(Math.round(i.distKm * 20) * 50)} mètres`;
  const dir = i.bearing != null ? ` ${atDir(i.bearing)}` : '';
  const alt = i.dAlt == null ? '' : Math.abs(i.dAlt) < 15 ? ', même altitude' : `, ${nf(Math.round(Math.abs(i.dAlt) / 10) * 10)} mètres plus ${i.dAlt > 0 ? 'haut' : 'bas'}`;
  const trend = i.closingMs == null ? '' : i.closingMs > 2 ? ', se rapproche' : i.closingMs < -2 ? ', s\'éloigne' : '';
  const where = i.gps ? '' : ', position estimée';
  return `${i.level === 'danger' ? 'Alerte trafic' : 'Trafic'} : ${code}${dist}${dir}${alt}${trend}${where}.`;
}
