// Point de non-retour : dernier point de la route aller où un demi-tour direct vers le home garde encore la réserve.
// Retour = trajet direct jusqu'au home (RTL d'ArduPlane) à la vitesse air de croisière mesurée, avec le vent mesuré
// (triangle des vitesses), au courant de croisière mesuré, puis l'atterrissage VTOL (énergie calibrée par WindPath).
// La consommation jusqu'à un point plus loin sur la route suit l'estimation WindPath corrigée par le rapport réel / estimé.
// Même définition de marge que la projection : 1 − total × (1 + réserve) / capacité.
import type { FlightSummary, Sample } from './flight.ts';
import type { WindpathEstimate } from '../windpathEngine.ts';
import { estAt, etaAt } from './compare.ts';
import type { Comparison, Level } from './compare.ts';

export interface ReturnLeg {
  /** distance directe au home (km) */
  km: number;
  /** durée du retour (s), vent compris */
  seconds: number;
  /** vitesse sol vers le home (m/s) */
  groundSpeedMs: number;
  /** énergie du retour : batterie principale (croisière) + atterrissage VTOL (mAh) */
  mah: number;
  /** marge après réserve à l'atterrissage en faisant demi-tour (% de la capacité) */
  marginPct: number;
}

export interface NoReturn {
  /** demi-tour maintenant */
  now: ReturnLeg;
  /** point de non-retour le long de la mission (km) ; null s'il est déjà dépassé */
  pnrKm: number | null;
  /** temps avant le point de non-retour au rythme du plan (s) */
  pnrInS: number | null;
  /** distance restant jusqu'au point de non-retour (km) */
  pnrDistKm: number | null;
  /** le demi-tour reste possible jusqu'au point de retournement (largage) : pas de point de non-retour sur l'aller */
  beyondTurn: boolean;
  /** demi-tour maintenant déjà sous la réserve */
  passed: boolean;
  /** distance de mission du point de retournement (largage, sinon point le plus éloigné du home) */
  turnKm: number;
  /** données utilisées (affichées en infobulle) */
  basis: { currentA: number; airspeedMs: number; windMs: number; windDir: number | null; windMeasured: boolean };
  level: Level;
  /** texte d'alerte (null sans alerte) */
  alert: string | null;
}

/** alerte quand le point de non-retour approche (marge de la mission insuffisante) */
export const PNR_WARN_S = 300;
export const PNR_DANGER_S = 120;
/** marge de la mission en dessous de laquelle le point de non-retour devient une alerte */
const MISSION_MARGIN_WARN = 10;

const rad = Math.PI / 180;
const R = 6371;
function distKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const y = Math.sin((b.lon - a.lon) * rad) * Math.cos(b.lat * rad);
  const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lon - a.lon) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

/** vitesse sol sur une route (°) avec une vitesse air et un vent venant de windDir (°) */
export function groundSpeed(airspeed: number, track: number, windMs: number, windDir: number | null): number {
  if (!windMs || windDir == null) return airspeed;
  const rel = (track - windDir) * rad;
  const head = windMs * Math.cos(rel); // vent de face (+)
  const cross = windMs * Math.sin(rel);
  if (Math.abs(cross) >= airspeed) return 0;
  return Math.sqrt(airspeed * airspeed - cross * cross) - head;
}

/** position sur la route prévue à une distance de mission */
function posAt(est: WindpathEstimate, x: number): { lat: number; lon: number } {
  const pts = est.points;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].km < x) continue;
    const a = pts[i - 1], b = pts[i];
    const f = b.km > a.km ? Math.min(1, Math.max(0, (x - a.km) / (b.km - a.km))) : 1;
    return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
  }
  const l = pts[pts.length - 1];
  return { lat: l.lat, lon: l.lon };
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export interface NoReturnInput {
  est: WindpathEstimate;
  cmp: Comparison;
  flight: FlightSummary;
  home: { lat: number; lon: number };
  /** position actuelle du drone */
  pos: { lat: number; lon: number };
  /** vent mesuré (moyenne 30 s en croisière) ; sinon la prévision du tronçon est utilisée */
  wind: { ms: number; dir: number | null } | null;
}

/**
 * Point de non-retour. null hors croisière aller (avant la transition stabilisée, après le largage ou un QRF),
 * sans courant de croisière mesuré, ou sans capacité de pack connue.
 */
export function noReturn({ est, cmp, flight, home, pos, wind }: NoReturnInput): NoReturn | null {
  const cap = est.capacityMah;
  const pts = est.points;
  if (!cap || pts.length < 2 || cmp.landed || cmp.endUnknown || cmp.realNow == null) return null;
  if (flight.dropAt != null || flight.qrf || flight.transitionAt == null) return null;
  const s = flight.series;
  const last = s[s.length - 1];
  if (!last || last.phase !== 'croisiere') return null;

  // courant et vitesse air de croisière mesurés : 5 dernières minutes, à partir d'1 min après la transition (la montée
  // les gonfle). Le courant instantané varie beaucoup (montées, descentes, virages : 13 à 40 A sur une minute d'un vol
  // MAL3) : on prend la consommation du compteur sur la fenêtre, plus stable qu'une moyenne courte.
  const from = Math.max(last.t - 300000, flight.transitionAt + 60000);
  const cruise = s.filter((x: Sample) => x.t >= from && x.phase === 'croisiere');
  if (cruise.length < 10) return null;
  const a0 = cruise[0], a1 = cruise[cruise.length - 1];
  const spanS = (a1.t - a0.t) / 1000;
  const currentA = spanS >= 60 ? ((a1.mah - a0.mah) * 3.6) / spanS : mean(cruise.filter((x) => x.a != null).map((x) => x.a!));
  if (currentA == null || currentA <= 0) return null;
  const airspeedMs = mean(cruise.filter((x) => x.airspeed != null && x.airspeed > 10).map((x) => x.airspeed!)) ?? est.cruiseSpeedMs ?? 23;

  // vent : mesuré, sinon prévu sur le tronçon en cours
  const row = cmp.currentRow != null ? pts[Math.max(1, cmp.currentRow)] : null;
  const windMeasured = wind != null;
  const windMs = wind?.ms ?? row?.windMs ?? 0;
  const windDir = wind ? wind.dir : row?.windDir ?? null;

  // énergie VTOL : déjà consommée (mesurée, sinon calibrée pour le décollage) + atterrissage à venir (calibré)
  const vt = est.vtolUnmetered;
  const vtolUsed = flight.vtolSource ? flight.vtolMah : vt.takeoff;
  const reserve = 1 + est.reserveFraction;

  const leg = (p: { lat: number; lon: number }, usedMain: number): ReturnLeg => {
    const km = distKm(p, home);
    const gs = groundSpeed(airspeedMs, bearing(p, home), windMs, windDir);
    const seconds = gs > 3 ? (km * 1000) / gs : Infinity;
    const mah = (currentA * seconds) / 3.6 + vt.landing;
    const total = usedMain + vtolUsed + mah;
    return { km, seconds, groundSpeedMs: gs, mah, marginPct: Number.isFinite(total) ? (1 - (total * reserve) / cap) * 100 : -Infinity };
  };

  const x0 = cmp.progressKm;
  const now = leg(pos, cmp.realNow);

  // point de retournement : largage prévu, sinon le point de la mission le plus éloigné du home
  const dropRow = pts.find((p) => p.drop);
  const turnKm = dropRow ? dropRow.km : pts.reduce((b, p) => (distKm(p, home) > distKm(b, home) ? p : b), pts[0]).km;
  const ratio = cmp.ratio ?? 1;
  const estX0 = estAt(pts, x0) ?? 0;
  const usedAt = (x: number) => cmp.realNow! + Math.max(0, (estAt(pts, x) ?? 0) - estX0) * ratio;

  let pnrKm: number | null = null;
  let beyondTurn = false;
  const passed = now.marginPct < 0;
  if (!passed) {
    if (x0 >= turnKm) beyondTurn = true;
    else {
      const step = Math.max(0.05, (turnKm - x0) / 200);
      pnrKm = turnKm;
      beyondTurn = true;
      let prev = x0;
      for (let x = x0 + step; x <= turnKm + 1e-9; x += step) {
        if (leg(posAt(est, x), usedAt(x)).marginPct < 0) {
          // affinage par dichotomie entre le dernier point possible et le premier impossible
          let lo = prev, hi = x;
          for (let k = 0; k < 12; k++) {
            const mid = (lo + hi) / 2;
            if (leg(posAt(est, mid), usedAt(mid)).marginPct < 0) hi = mid; else lo = mid;
          }
          pnrKm = lo;
          beyondTurn = false;
          break;
        }
        prev = x;
      }
    }
  }
  const t0 = pts[0].eta;
  const pnrInS = pnrKm != null && !beyondTurn ? Math.max(0, (etaAt(pts, pnrKm, t0) - etaAt(pts, x0, t0)) / 1000) : null;
  const pnrDistKm = pnrKm != null && !beyondTurn ? Math.max(0, pnrKm - x0) : null;

  // alerte seulement si la mission elle-même ne garde pas une marge suffisante : sinon le point de non-retour
  // est une information (la mission prévue revient de toute façon)
  const mission = cmp.marginPct;
  let level: Level = 'ok';
  let alert: string | null = null;
  const min = (sec: number) => Math.max(1, Math.round(sec / 60));
  if (mission != null && !beyondTurn) {
    if (passed && mission < 0) {
      level = 'danger';
      alert = now.marginPct > mission
        ? `point de non-retour dépassé : demi-tour ${Math.round(now.marginPct)} % après réserve, mission ${Math.round(mission)} %`
        : `point de non-retour dépassé : ni la mission ni un demi-tour ne gardent la réserve`;
    } else if (pnrInS != null && mission < 0 && pnrInS <= PNR_DANGER_S) {
      level = 'danger';
      alert = `point de non-retour dans ${min(pnrInS)} min : au-delà, un demi-tour entamerait la réserve (mission ${Math.round(mission)} %)`;
    } else if (pnrInS != null && mission < MISSION_MARGIN_WARN && pnrInS <= PNR_WARN_S) {
      level = 'warn';
      alert = `point de non-retour dans ${min(pnrInS)} min (marge mission ${Math.round(mission)} % après réserve)`;
    }
  }

  return {
    now, pnrKm, pnrInS, pnrDistKm, beyondTurn, passed, turnKm,
    basis: { currentA, airspeedMs, windMs, windDir, windMeasured },
    level, alert,
  };
}
