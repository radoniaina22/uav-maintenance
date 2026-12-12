// Onglet « Trafic & météo » du cockpit Pilotage : autres vols du drone port autour de notre drone (portée
// centrée sur sa position GPS, nord en haut) et météo : vent mesuré par le drone comparé à la prévision,
// prévision le long de la route, conditions au drone port et à la destination pour les 3 prochaines heures.
import { useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { WEATHER_LIMITS, fetchWeather, flightVerdict, weatherText } from '../../lib/dashboard';
import type { Weather } from '../../lib/dashboard';
import type { OwnState, TrafficItem } from '../../lib/cockpitTraffic';
import { TRAFFIC_DANGER_KM, TRAFFIC_FRESH_S, TRAFFIC_WARN_KM, dirShort, toLocalKm, worstTraffic } from '../../lib/cockpitTraffic';
import type { WindpathEstimate } from '../../lib/windpathEngine';
import { CK, Panel, Readout, levelColor, num } from './instruments';
import type { CkLevel } from './instruments';

/** autres drones : violet, comme sur la carte de la Planification */
const OTHER = '#b48cff';

export interface Site { key: string; label: string; name: string; lat: number; lon: number }
export interface WindNow {
  /** vent mesuré par le drone (moyenne 30 s), null hors croisière */
  measured: { ms: number; dir: number | null } | null;
  /** pourquoi il n'y a pas de mesure */
  measuredNote: string;
  /** vent prévu par WindPath sur le tronçon en cours (ou le premier, au sol) */
  forecast: { ms: number | null; dir: number | null; gust: number | null } | null;
  /** route du tronçon en cours (°) */
  track: number | null;
  check: { level: CkLevel; text: string } | null;
}

/** vent mesuré nettement plus fort que prévu, ou fort : l'estimation d'énergie est probablement trop optimiste */
export function windCheck(measured: number | null, forecast: number | null): { level: CkLevel; text: string } | null {
  if (measured == null) return null;
  if (measured > WEATHER_LIMITS.gustMax) return { level: 'danger', text: `vent mesuré ${num(measured, 1)} m/s, au-delà de ${WEATHER_LIMITS.gustMax} m/s` };
  if (measured > WEATHER_LIMITS.windMax) return { level: 'warn', text: `vent mesuré fort : ${num(measured, 1)} m/s` };
  if (forecast != null && measured - forecast > 3 && measured > forecast * 1.5) {
    return { level: 'warn', text: `vent mesuré ${num(measured, 1)} m/s, prévu ${num(forecast, 1)} m/s : consommation probablement sous-estimée` };
  }
  return { level: 'ok', text: forecast != null ? `vent conforme à la prévision (${num(forecast, 1)} m/s)` : 'vent mesuré' };
}

const windLevel = (ms: number | null | undefined, gust?: number | null): CkLevel | null => {
  if (ms == null) return null;
  if (ms > WEATHER_LIMITS.windMax || (gust != null && gust > WEATHER_LIMITS.gustMax)) return 'danger';
  return ms > WEATHER_LIMITS.windOk ? 'warn' : 'ok';
};
const hm = (t: number) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Indian/Antananarivo' });

export function TrafficWeather(props: {
  strip: ReactNode;
  own: OwnState | null;
  ownRoute: { lat: number; lon: number }[];
  drop: { lat: number; lon: number } | null;
  items: TrafficItem[];
  sites: Site[];
  wind: WindNow;
  est: WindpathEstimate | null;
  currentRow: number | null;
  winds: Map<number, { ms: number; dir: number | null }>;
  /** heure de passage projetée d'un point (décalage depuis le décollage prévu), null au sol */
  timeAt: (estRel: number) => number | null;
  /** trafic par le réseau local (application Windows 0.6.4+) : autres GCS entendus */
  lan?: { available: boolean; peers: number };
}) {
  const { items, wind } = props;
  const tLevel = worstTraffic(items);
  const home = props.sites.find((s) => s.key === 'depart') ?? null;
  const center = props.own ?? (home ? { lat: home.lat, lon: home.lon } : props.ownRoute[0] ?? null);
  const near = items.filter((i) => i.level === 'warn' || i.level === 'danger').length;
  return (
    <main className="ck-tw">
      <div className="ck-tw-strip">{props.strip}</div>
      <Panel title="Trafic du drone port" led={tLevel === 'ok' ? 'ok' : tLevel} className="ck-tw-traffic" style={{ ['--i' as string]: 1 }}
        right={`${items.filter((i) => i.f.status === 'vol').length} en vol${near ? ` · ${near} à moins de ${TRAFFIC_WARN_KM} km` : ''}`}>
        {center ? (
          <TrafficScope center={center} own={props.own} route={props.ownRoute} drop={props.drop} home={home} items={items} />
        ) : <div className="ck-empty">Position inconnue : en attente du GPS du drone</div>}
        <TrafficList items={items} hasOwn={!!props.own} />
        {props.lan?.available && (
          <div className={`ck-tw-lan${props.lan.peers ? '' : ' is-warn'}`}
            title="Positions échangées directement entre les portables du drone port, sans internet ; le serveur reste la seconde voie">
            {props.lan.peers
              ? `Réseau local : ${props.lan.peers} autre${props.lan.peers > 1 ? 's' : ''} GCS entendu${props.lan.peers > 1 ? 's' : ''}`
              : 'Réseau local : aucun autre GCS entendu (autre portable éteint, pare-feu Windows ou Wi-Fi qui isole les appareils ?)'}
          </div>
        )}
      </Panel>
      <div className="ck-tw-col">
        <Panel title="Vent sur le tronçon" led={wind.check?.level ?? null} className="ck-tw-wind" style={{ ['--i' as string]: 2 }}
          right={<span className="ck-legend"><span><i style={{ background: CK.real }} />mesuré</span><span><i style={{ background: CK.est }} />prévu</span></span>}>
          <WindPanel wind={wind} />
        </Panel>
        <Panel title="Prévision le long de la route" className="ck-tw-route" style={{ ['--i' as string]: 3 }}
          right={props.est ? 'WindPath · Open-Meteo' : undefined}>
          {props.est ? <RouteWeather est={props.est} currentRow={props.currentRow} winds={props.winds} timeAt={props.timeAt} />
            : <div className="ck-empty">En attente de l'estimation WindPath</div>}
        </Panel>
      </div>
      <Panel title="Départ et destination · 3 h" className="ck-tw-sites" style={{ ['--i' as string]: 4 }} right="Open-Meteo, 10 m du sol">
        {props.sites.length ? props.sites.map((s) => <SiteWeather key={`${s.key}:${s.lat},${s.lon}`} site={s} />)
          : <div className="ck-empty">Coordonnées du drone port et de la destination inconnues</div>}
      </Panel>
    </main>
  );
}

/* ------------------------------------------------------------------ radar trafic (nord en haut) */
const RANGES = [12, 20, 30, 50, 80];
const SIZE = 540, HALF = SIZE / 2, PAD = 18, RADIUS = HALF - PAD;
/** teinte du radar (grille, balayage) : distincte du cyan de notre drone et du violet des autres */
const RADAR = '#2fe0a8';
/** un tour de balayage (s) : les échos s'allument au passage */
const SWEEP_S = 4;
/** vecteur de déplacement : position dans 2 min à cap et vitesse constants */
const VECTOR_S = 120;
const TRAIL_SLICES = 28, TRAIL_DEG = 70;

/** point du cercle à l'angle `deg` (degrés, sens horaire depuis le nord) */
const polar = (deg: number, r: number) => ({ x: HALF + r * Math.sin((deg * Math.PI) / 180), y: HALF - r * Math.cos((deg * Math.PI) / 180) });
const wedge = (a1: number, a2: number) => {
  const p = polar(a1, RADIUS), q = polar(a2, RADIUS);
  return `M${HALF},${HALF} L${p.x.toFixed(1)},${p.y.toFixed(1)} A${RADIUS},${RADIUS} 0 0 1 ${q.x.toFixed(1)},${q.y.toFixed(1)}Z`;
};
const bearingLabel = (d: number) => ({ 0: 'N', 90: 'E', 180: 'S', 270: 'O' } as Record<number, string>)[d] ?? String(d).padStart(3, '0');

/** animations coupées si Windows demande de réduire les animations (les animations SVG ne suivent pas la règle CSS) */
function useMotion() {
  const q = '(prefers-reduced-motion: reduce)';
  const [ok, setOk] = useState(() => !window.matchMedia?.(q).matches);
  useEffect(() => {
    const m = window.matchMedia?.(q);
    if (!m) return;
    const on = () => setOk(!m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return ok;
}

function TrafficScope({ center, own, route, drop, home, items }: {
  center: { lat: number; lon: number }; own: OwnState | null; route: { lat: number; lon: number }[];
  drop: { lat: number; lon: number } | null; home: Site | null; items: TrafficItem[];
}) {
  const gid = `ckr${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const loc = (p: { lat: number; lon: number }) => toLocalKm(center.lat, center.lon, p.lat, p.lon);
  const far = Math.max(0, ...route.map((p) => Math.hypot(loc(p).x, loc(p).y)),
    ...items.filter((i) => i.f.lat != null && i.f.lon != null).map((i) => Math.hypot(loc({ lat: i.f.lat!, lon: i.f.lon! }).x, loc({ lat: i.f.lat!, lon: i.f.lon! }).y)));
  const range = RANGES.find((r) => r >= far * 1.08) ?? RANGES[RANGES.length - 1];
  const s = RADIUS / range;
  const xy = (p: { lat: number; lon: number }) => { const q = loc(p); return { x: HALF + q.x * s, y: HALF - q.y * s }; };
  const clamp = (p: { x: number; y: number }) => {
    const dx = p.x - HALF, dy = p.y - HALF, d = Math.hypot(dx, dy);
    return d > RADIUS ? { x: HALF + (dx / d) * RADIUS, y: HALF + (dy / d) * RADIUS, out: true } : { ...p, out: false };
  };
  const path = (pts: { lat: number; lon: number }[]) => pts.map((p, i) => { const q = xy(p); return `${i ? 'L' : 'M'}${q.x.toFixed(1)},${q.y.toFixed(1)}`; }).join('');
  /** vecteur à 2 min (px) depuis la position */
  const vector = (track: number | null, speed: number | null) => {
    if (track == null || speed == null || speed < 1) return null;
    const km = (speed * VECTOR_S) / 1000;
    return { x: km * s * Math.sin((track * Math.PI) / 180), y: -km * s * Math.cos((track * Math.PI) / 180) };
  };
  /** l'écho s'allume quand le balayage passe sur son gisement (vu du centre du radar) : animations SVG,
   *  sur l'horloge du même document que le balayage, donc synchronisées (arrondi à 5° : pas de saut à chaque position) */
  const sweepBegin = (x: number, y: number) => {
    const deg = Math.round((((Math.atan2(x - HALF, HALF - y) * 180) / Math.PI + 360) % 360) / 5) * 5;
    return `${((deg / 360) * SWEEP_S).toFixed(2)}s`;
  };
  const motion = useMotion();
  const tri = (heading: number | null, size: number) => (heading == null
    ? <circle r={size * 0.55} />
    : <path d={`M0,${-size} L${size * 0.62},${size * 0.75} L0,${size * 0.35} L${-size * 0.62},${size * 0.75}Z`} transform={`rotate(${heading})`} />);
  const ownPt = own ? xy(own) : null;
  const ownVec = own ? vector(own.track, own.speed) : null;
  // étiquettes des drones proches l'une de l'autre : décalées vers le bas pour ne pas se chevaucher
  const placed: { x: number; y: number }[] = [];
  const labelY = (x: number, y: number) => {
    let dy = 0;
    while (placed.some((p) => Math.abs(p.x - x) < 110 && Math.abs(p.y - (y + dy)) < 30) && dy < 150) dy += 30;
    placed.push({ x, y: y + dy });
    return dy;
  };
  const alertRing = (km: number, color: string, dash: string) => (km <= range ? (
    <g key={km}>
      <circle cx={HALF} cy={HALF} r={km * s} fill="none" stroke={color} strokeWidth={1.2} strokeDasharray={dash} opacity={0.75} />
      <text x={polar(135, km * s).x + 4} y={polar(135, km * s).y + 12} className="ck-svg-tick" style={{ fill: color }}>{km} km</text>
    </g>
  ) : null);
  return (
    <div className="ck-scope">
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} role="img" aria-label={`Radar trafic, rayon ${range} km, nord en haut`}>
        <defs>
          <radialGradient id={`${gid}-bg`}>
            <stop offset="0%" stopColor={RADAR} stopOpacity={0.1} />
            <stop offset="70%" stopColor={RADAR} stopOpacity={0.035} />
            <stop offset="100%" stopColor={RADAR} stopOpacity={0.01} />
          </radialGradient>
          <clipPath id={`${gid}-clip`}><circle cx={HALF} cy={HALF} r={RADIUS} /></clipPath>
        </defs>
        {/* fond, cercles de distance, axes et graduations de cap */}
        <circle cx={HALF} cy={HALF} r={RADIUS} fill={`url(#${gid}-bg)`} stroke={RADAR} strokeOpacity={0.45} strokeWidth={1.5} />
        {[1, 2, 3].map((k) => <circle key={k} cx={HALF} cy={HALF} r={(RADIUS * k) / 4} fill="none" stroke={RADAR} strokeOpacity={0.14} />)}
        {[1, 2, 3].map((k) => (
          <text key={`l${k}`} x={HALF + 4} y={HALF - (RADIUS * k) / 4 - 4} className="ck-svg-tick ck-radar-km">{num((range * k) / 4, Number.isInteger((range * k) / 4) ? 0 : 1)}</text>
        ))}
        <text x={HALF + 4} y={PAD + 54} className="ck-svg-tick ck-radar-km">{range} km</text>
        <line x1={PAD} y1={HALF} x2={SIZE - PAD} y2={HALF} stroke={RADAR} strokeOpacity={0.1} />
        <line x1={HALF} y1={PAD} x2={HALF} y2={SIZE - PAD} stroke={RADAR} strokeOpacity={0.1} />
        {Array.from({ length: 36 }, (_, k) => k * 10).map((d) => {
          const major = d % 30 === 0;
          const a = polar(d, RADIUS), b = polar(d, RADIUS - (major ? 11 : 5));
          return <line key={d} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={RADAR} strokeOpacity={major ? 0.6 : 0.3} />;
        })}
        {Array.from({ length: 12 }, (_, k) => k * 30).map((d) => {
          const p = polar(d, RADIUS - 22);
          return <text key={`b${d}`} x={p.x} y={p.y + 4} textAnchor="middle" className={`ck-svg-tick ck-radar-brg${d % 90 === 0 ? ' is-card' : ''}`}>{bearingLabel(d)}</text>;
        })}
        {alertRing(TRAFFIC_WARN_KM, CK.warn, '6 5')}
        {alertRing(TRAFFIC_DANGER_KM, CK.danger, '3 4')}

        {/* balayage : traînée qui s'estompe derrière la ligne */}
        <g clipPath={`url(#${gid}-clip)`}>
          <g className="ck-radar-sweep">
            {motion && <animateTransform attributeName="transform" type="rotate" from={`0 ${HALF} ${HALF}`} to={`360 ${HALF} ${HALF}`} dur={`${SWEEP_S}s`} repeatCount="indefinite" />}
            {Array.from({ length: TRAIL_SLICES }, (_, k) => {
              const step = TRAIL_DEG / TRAIL_SLICES;
              return <path key={k} d={wedge(-(k + 1) * step, -k * step + 1)} fill={RADAR} opacity={0.2 * (1 - k / TRAIL_SLICES) ** 1.8} />;
            })}
            <line x1={HALF} y1={HALF} x2={HALF} y2={PAD} stroke={RADAR} strokeWidth={2} strokeOpacity={0.85} />
          </g>
        </g>

        {/* routes et repères */}
        {route.length > 1 && <path d={path(route)} fill="none" stroke={CK.real} strokeOpacity={0.5} strokeWidth={2} strokeDasharray="5 5" clipPath={`url(#${gid}-clip)`} />}
        {items.map((i) => (i.f.route && i.f.route.length > 1 && i.f.status !== 'arrive'
          ? <path key={`r-${i.f.user_id}`} d={path(i.f.route.map((r) => ({ lat: r[0], lon: r[1] })))} fill="none" stroke={OTHER} strokeOpacity={0.35} strokeWidth={1.5} strokeDasharray="4 6" clipPath={`url(#${gid}-clip)`} />
          : null))}
        {drop && (() => { const q = xy(drop); return <circle cx={q.x} cy={q.y} r={5} fill="none" stroke={CK.drop} strokeWidth={2} />; })()}
        {home && (() => { const q = xy(home); return <rect x={q.x - 5} y={q.y - 5} width={10} height={10} fill="none" stroke={CK.text} strokeWidth={1.5}><title>{home.name}</title></rect>; })()}

        {/* échos des autres drones */}
        {items.map((i) => {
          if (i.f.lat == null || i.f.lon == null) return null;
          const q = clamp(xy({ lat: i.f.lat, lon: i.f.lon }));
          const ly = labelY(q.x, q.y);
          const color = i.level === 'danger' ? CK.danger : i.level === 'warn' ? CK.warn : OTHER;
          const stale = i.ageS > TRAFFIC_FRESH_S;
          const left = q.x > SIZE - 130;
          const flying = i.f.status === 'vol';
          const v = flying && !q.out ? vector(i.f.heading_deg, i.f.ground_speed_ms) : null;
          return (
            <g key={i.f.user_id} transform={`translate(${q.x.toFixed(1)},${q.y.toFixed(1)})`} opacity={stale ? 0.45 : 1} style={{ fill: color, color }}>
              {v && <line x1={0} y1={0} x2={v.x} y2={v.y} stroke={color} strokeWidth={1.5} strokeOpacity={0.7} />}
              {flying && !stale && motion && (
                <circle className="ck-blip" r={6} opacity={0}>
                  <animate attributeName="r" values="6;24;24" keyTimes="0;0.3;1" dur={`${SWEEP_S}s`} begin={sweepBegin(q.x, q.y)} repeatCount="indefinite" />
                  <animate attributeName="opacity" values="0.95;0;0" keyTimes="0;0.3;1" dur={`${SWEEP_S}s`} begin={sweepBegin(q.x, q.y)} repeatCount="indefinite" />
                </circle>
              )}
              {i.level === 'danger' && !stale && <circle className="ck-blip is-danger" r={9} />}
              {flying ? tri(q.out ? null : i.f.heading_deg, 10) : <circle r={5} fill="none" stroke={color} strokeWidth={2} />}
              {ly !== 0 && <line x1={0} y1={0} x2={left ? -10 : 10} y2={ly - 6} stroke={color} strokeOpacity={0.5} />}
              <text x={left ? -12 : 12} y={ly - 2} textAnchor={left ? 'end' : 'start'} className="ck-svg-value" style={{ fill: color }}>{i.f.drone_code}</text>
              <text x={left ? -12 : 12} y={ly + 13} textAnchor={left ? 'end' : 'start'} className="ck-svg-tick" style={{ fill: color }}>
                {i.distKm != null ? `${num(i.distKm, 1)} km` : ''}{q.out ? ' →' : ''}{!i.gps ? ' · estimé' : ''}
              </text>
            </g>
          );
        })}

        {/* notre drone */}
        {ownPt && (
          <g transform={`translate(${ownPt.x.toFixed(1)},${ownPt.y.toFixed(1)})`} style={{ fill: CK.real, color: CK.real }}>
            {ownVec && <line x1={0} y1={0} x2={ownVec.x} y2={ownVec.y} stroke={CK.real} strokeWidth={2} strokeOpacity={0.8} />}
            <circle r={15} fill="none" stroke={CK.real} strokeOpacity={0.35} />
            {tri(own!.track, 11)}
          </g>
        )}
      </svg>
      <div className="ck-scope-legend">
        <span><i style={{ background: CK.real }} />notre drone</span>
        <span><i style={{ background: OTHER }} />autres vols</span>
        <span><i className="is-vec" />vecteur 2 min</span>
      </div>
    </div>
  );
}

function TrafficList({ items, hasOwn }: { items: TrafficItem[]; hasOwn: boolean }) {
  if (!items.length) return <div className="ck-tw-none">Aucun autre vol en cours sur le drone port.</div>;
  return (
    <ul className="ck-tw-list">
      {items.map((i) => {
        const stale = i.ageS > TRAFFIC_FRESH_S;
        const trend = i.cpa && i.closingMs != null && i.closingMs > 2
          ? `se rapproche · ${num(i.cpa.km, 1)} km dans ${Math.max(1, Math.round(i.cpa.inS / 60))} min`
          : i.closingMs != null && i.closingMs < -2 ? 's\'éloigne' : null;
        return (
          <li key={i.f.user_id} className={`is-${i.level ?? 'off'}`}>
            <i style={{ background: i.level === 'danger' || i.level === 'warn' ? levelColor(i.level) : OTHER }} />
            <b>{i.f.drone_code}</b>
            <span className="ck-tw-dist">{i.distKm != null ? `${num(i.distKm, 1)} km` : '—'}{i.bearing != null ? ` ${dirShort(i.bearing)}` : ''}</span>
            <span className="ck-tw-alt">{i.dAlt != null ? `${i.dAlt >= 0 ? '+' : '−'}${num(Math.abs(Math.round(i.dAlt)))} m` : i.f.altitude_m != null ? `${num(i.f.altitude_m)} m` : ''}</span>
            <small>
              {[i.f.status === 'vol' ? i.f.phase ?? 'en vol' : i.f.status === 'arrive' ? 'arrivé' : 'au sol',
                i.f.pilot_name, i.gps ? (i.f.via === 'lan' ? 'GPS · réseau local' : 'GPS') : 'position estimée (plan)', stale ? `signal ${Math.round(i.ageS)} s` : null, trend,
                !hasOwn ? 'distance : GPS du drone attendu' : null].filter(Boolean).join(' · ')}
            </small>
          </li>
        );
      })}
    </ul>
  );
}

/* ------------------------------------------------------------------ vent */
function WindRose({ measured, forecast, track }: { measured: { ms: number; dir: number | null } | null; forecast: { dir: number | null } | null; track: number | null }) {
  const R = 64;
  // flèche dans le sens où le vent souffle (il vient de `dir`)
  const arrow = (dir: number, color: string, dash?: string) => (
    <g transform={`rotate(${dir + 180})`}>
      <line x1={0} y1={R - 4} x2={0} y2={-R + 14} stroke={color} strokeWidth={3} strokeDasharray={dash} />
      <path d={`M0,${-R + 4} L7,${-R + 18} L-7,${-R + 18}Z`} fill={color} />
    </g>
  );
  return (
    <svg className="ck-rose" viewBox={`${-R - 16} ${-R - 16} ${2 * R + 32} ${2 * R + 32}`} role="img"
      aria-label={`Vent mesuré ${measured?.dir != null ? `du ${dirShort(measured.dir)}` : 'inconnu'}${forecast?.dir != null ? `, prévu du ${dirShort(forecast.dir)}` : ''}`}>
      <circle r={R} fill="rgba(255,255,255,0.02)" stroke={CK.line} />
      {['N', 'E', 'S', 'O'].map((l, k) => (
        <text key={l} x={Math.sin((k * Math.PI) / 2) * (R + 9)} y={-Math.cos((k * Math.PI) / 2) * (R + 9) + 4} textAnchor="middle" className="ck-svg-label">{l}</text>
      ))}
      {track != null && <line x1={0} y1={0} x2={Math.sin((track * Math.PI) / 180) * R} y2={-Math.cos((track * Math.PI) / 180) * R} stroke={CK.text} strokeOpacity={0.5} strokeWidth={1.5} strokeDasharray="2 4" />}
      {forecast?.dir != null && arrow(forecast.dir, CK.est, '6 4')}
      {measured?.dir != null && arrow(measured.dir, CK.real)}
    </svg>
  );
}

function WindPanel({ wind }: { wind: WindNow }) {
  const m = wind.measured, f = wind.forecast;
  const comp = m?.dir != null && wind.track != null ? (() => {
    const a = ((m.dir - wind.track) * Math.PI) / 180;
    return { head: m.ms * Math.cos(a), cross: m.ms * Math.sin(a) };
  })() : null;
  return (
    <div className="ck-tw-windbody">
      <WindRose measured={m} forecast={f} track={wind.track} />
      <div className="ck-tw-windvals">
        <Readout label="Mesuré par le drone · 30 s" value={m?.ms ?? null} digits={1} unit="m/s" size="md" level={wind.check?.level === 'ok' ? null : wind.check?.level}
          sub={m ? (m.dir != null ? `vient du ${dirShort(m.dir)} (${Math.round(((m.dir % 360) + 360) % 360)}°)` : 'direction inconnue') : wind.measuredNote} />
        <Readout label="Prévu sur le tronçon" value={f?.ms ?? null} digits={1} unit="m/s" size="sm"
          sub={f ? `${f.dir != null ? `du ${dirShort(f.dir)} (${Math.round(((f.dir % 360) + 360) % 360)}°)` : ''}${f.gust != null ? ` · rafales ${num(f.gust, 1)}` : ''}` : 'pas de prévision'} />
        <div className="ck-row2">
          <Readout label={comp && comp.head < 0 ? 'Vent arrière' : 'Vent de face'} value={comp ? Math.abs(comp.head) : null} digits={1} unit="m/s" size="sm" />
          <Readout label={`Travers${comp ? (comp.cross >= 0 ? ' · de droite' : ' · de gauche') : ''}`} value={comp ? Math.abs(comp.cross) : null} digits={1} unit="m/s" size="sm" />
        </div>
        {wind.check && wind.check.level !== 'ok' && <span className={`ck-tw-check is-${wind.check.level}`}>{wind.check.level === 'danger' ? '■' : '▲'} {wind.check.text}</span>}
      </div>
    </div>
  );
}

function RouteWeather({ est, currentRow, winds, timeAt }: {
  est: WindpathEstimate; currentRow: number | null; winds: Map<number, { ms: number; dir: number | null }>; timeAt: (estRel: number) => number | null;
}) {
  const t0 = est.points[0]?.eta ?? 0;
  return (
    <div className="ck-tw-routebody">
      <table className="ck-tw-table">
        <thead><tr><th>Point</th><th>Heure</th><th className="is-est">Vent prévu</th><th className="is-est">Rafales</th><th className="is-real">Mesuré</th></tr></thead>
        <tbody>
          {est.points.map((p, i) => {
            if (i === 0) return null;
            const lv = windLevel(p.windMs, p.gust);
            const mw = winds.get(p.seq);
            const at = timeAt(p.eta - t0);
            return (
              <tr key={p.seq} className={i === currentRow ? 'is-current' : currentRow != null && i < currentRow ? 'is-done' : ''}>
                <th>WP {p.seq}{p.drop && <em> largage</em>}</th>
                <td>{at != null ? hm(at) : `+${Math.round((p.eta - t0) / 60000)} min`}</td>
                <td style={{ color: lv === 'warn' || lv === 'danger' ? levelColor(lv) : undefined }}>{p.windMs != null ? `${num(p.windMs, 1)} m/s${p.windDir != null ? ` ${dirShort(p.windDir)}` : ''}` : '—'}</td>
                <td style={{ color: p.gust != null && p.gust > WEATHER_LIMITS.gustMax ? CK.danger : undefined }}>{p.gust != null ? num(p.gust, 1) : '—'}</td>
                <td className="is-real">{mw ? `${num(mw.ms, 1)} m/s${mw.dir != null ? ` ${dirShort(mw.dir)}` : ''}` : ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------------ drone port et destination */
function SiteWeather({ site }: { site: Site }) {
  const [w, setW] = useState<{ w?: Weather; error?: string }>({});
  useEffect(() => {
    let alive = true;
    const load = () => fetchWeather(site.lat, site.lon)
      .then((x) => alive && setW({ w: x }))
      .catch((e) => alive && setW({ error: e instanceof Error ? e.message : String(e) }));
    void load();
    const id = window.setInterval(load, 10 * 60_000);
    return () => { alive = false; window.clearInterval(id); };
  }, [site.lat, site.lon]);
  const c = w.w?.current;
  const v = c ? flightVerdict({ wind: c.wind, gust: c.gust, code: c.code, rainProb: w.w?.hours[0]?.rainProb }) : null;
  return (
    <section className="ck-site">
      <header>
        <span className="ck-site-label">{site.label}</span>
        <b>{site.name}</b>
        {v && <span className={`ck-site-verdict is-${v.level}`}>{v.label}</span>}
      </header>
      {c ? (
        <>
          <div className="ck-site-now">
            <Readout label="Vent" value={c.wind} digits={1} unit="m/s" size="sm" level={windLevel(c.wind) === 'ok' ? null : windLevel(c.wind)} sub={`du ${dirShort(c.dir)}`} />
            <Readout label="Rafales" value={c.gust} digits={1} unit="m/s" size="sm" level={c.gust > WEATHER_LIMITS.gustMax ? 'danger' : null} />
            <Readout label="Ciel" text={weatherText(c.code)} size="sm" sub={c.precip > 0 ? `${num(c.precip, 1)} mm` : undefined} />
          </div>
          {v && v.why.length > 0 && <span className={`ck-tw-check is-${v.level}`}>{v.level === 'danger' ? '■' : '▲'} {v.why.join(' · ')}</span>}
          <table className="ck-site-hours">
            <thead><tr><th /><th>Vent</th><th>Rafales</th><th>Pluie</th><th>Ciel</th></tr></thead>
            <tbody>
              {w.w!.hours.slice(1, 4).map((h) => {
                const hv = flightVerdict({ wind: h.wind, gust: h.gust, code: h.code, rainProb: h.rainProb });
                return (
                  <tr key={h.time} className={`is-${hv.level}`}>
                    <th>{h.time.slice(11, 16)}</th>
                    <td>{num(h.wind, 1)}</td>
                    <td>{num(h.gust, 1)}</td>
                    <td>{h.rainProb} %</td>
                    <td><i />{weatherText(h.code)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      ) : <div className="ck-dim">{w.error ?? 'Chargement de la prévision…'}</div>}
    </section>
  );
}
