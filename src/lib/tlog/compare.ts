// Comparaison estimation WindPath ↔ vol réel (tlog), et projection à l'atterrissage.
// Tout est exprimé le long de la mission prévue (km) : la position du drone est ramenée sur la branche
// en cours (point visé = MISSION_CURRENT). Les temps sont relatifs au décollage, ce qui permet de comparer
// un vol rejoué à une estimation calculée aujourd'hui.
import type { FlightSummary, Sample } from './flight.ts';
import type { EstimatePoint, WindpathEstimate } from '../windpathEngine.ts';

export type Level = 'ok' | 'warn' | 'danger';

/** seuils d'écart de consommation réel / estimé */
export const DEVIATION_WARN_PCT = 10;
export const DEVIATION_DANGER_PCT = 20;
/** marge après réserve (identique au verdict de la Planification) */
export const MARGIN_WARN_PCT = 10;
export const LANDING_V_WARN_MARGIN = 0.5;
/** en dessous de cette énergie de croisière estimée, le rapport réel / estimé n'est pas encore fiable */
const MIN_CRUISE_MAH = 1500;
/** écart signalé seulement au-delà de cette consommation estimée (~10 km de croisière) */
const MIN_ALERT_MAH = 3000;

export interface CompareRow {
  seq: number;
  name: string;
  km: number;
  drop: boolean;
  estMah: number;
  estV: number | null;
  /** passage prévu, en ms après le décollage */
  estRel: number;
  pass: { t: number; mah: number; v: number | null; delayS: number } | null;
  deltaPct: number | null;
}

export interface Comparison {
  rows: CompareRow[];
  totalKm: number;
  /** distance de mission parcourue (km) */
  progressKm: number;
  /** index de la ligne visée (prochain point) */
  currentRow: number | null;
  estNow: number | null;
  realNow: number | null;
  /** écart de consommation réel / estimé au même point de la mission (%) */
  deviationPct: number | null;
  /** rapport réel / estimé de la croisière, utilisé pour la projection */
  ratio: number | null;
  /** batterie principale à l'atterrissage (mAh, compteur depuis l'armement) */
  projectedMah: number | null;
  /** + énergie VTOL (mesurée ou calibrée) */
  projectedTotalMah: number | null;
  /** capacité restante à l'atterrissage (% de la capacité du pack) */
  remainingPct: number | null;
  /** marge après la réserve de route (% de la capacité), comme le verdict de la Planification */
  marginPct: number | null;
  projectedLandingMinV: number | null;
  /** décalage de tension mesuré / courbe WindPath (V) */
  voltageBiasV: number | null;
  /** retard (+) ou avance (−) sur l'horaire prévu (s) */
  delayS: number | null;
  projectedLandingAt: number | null;
  /** consommation principale autorisée avant d'entamer la réserve (mAh) */
  reserveLimitMah: number | null;
  curves: {
    estMah: { x: number; y: number }[];
    realMah: { x: number; y: number }[];
    projMah: { x: number; y: number }[];
    estV: { x: number; y: number }[];
    realV: { x: number; y: number }[];
  };
  level: Level;
  reasons: { level: Level; text: string }[];
  landed: boolean;
  /** vol clos sans atterrissage observé (télémétrie perdue, drone retrouvé désarmé ou redémarré) :
   *  écart et consommation arrêtés à la coupure, arrivée projetée seulement */
  endUnknown: boolean;
}

const rad = Math.PI / 180;
const km = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
};
const n1 = (v: number) => v.toLocaleString('fr-FR', { maximumFractionDigits: 1 });

/** valeur estimée (interpolée) à une distance de mission */
export function estAt(points: EstimatePoint[], d: number, key: 'cumMah' | 'v' = 'cumMah'): number | null {
  if (!points.length) return null;
  if (d <= points[0].km) return points[0][key];
  for (let i = 1; i < points.length; i++) {
    if (d <= points[i].km) {
      const a = points[i - 1], b = points[i];
      const av = a[key], bv = b[key];
      if (av == null || bv == null) return bv ?? av;
      return b.km === a.km ? bv : av + ((bv - av) * (d - a.km)) / (b.km - a.km);
    }
  }
  return points[points.length - 1][key];
}

/** temps estimé (ms après le décollage) à une distance de mission */
export function etaAt(points: EstimatePoint[], d: number, t0: number): number {
  if (d <= points[0].km) return points[0].eta - t0;
  for (let i = 1; i < points.length; i++) {
    if (d <= points[i].km) {
      const a = points[i - 1], b = points[i];
      return (b.km === a.km ? b.eta : a.eta + ((b.eta - a.eta) * (d - a.km)) / (b.km - a.km)) - t0;
    }
  }
  return points[points.length - 1].eta - t0;
}

/** distance de mission parcourue pour une position et un point visé */
export function missionProgress(points: EstimatePoint[], wp: number | null, pos: { lat: number; lon: number } | null, phase: Sample['phase']): number {
  if (!points.length) return 0;
  const total = points[points.length - 1].km;
  if (phase === 'atterrissage' || phase === 'pose') return total;
  if (phase === 'sol' || wp == null) return 0;
  const i = points.findIndex((p) => p.seq >= wp);
  if (i < 0) return total;
  if (i === 0) return 0;
  const a = points[i - 1], b = points[i];
  const leg = b.km - a.km;
  if (!pos || leg <= 0) return a.km;
  const frac = Math.min(1, Math.max(0, 1 - km(pos, b) / leg));
  return a.km + frac * leg;
}

export interface CompareOptions {
  /** tension de la courbe WindPath pour une consommation et un courant (moteur caché) */
  voltageAt?: (usedMah: number, currentA: number | null) => number | null;
  landingMinVoltage?: (landingStartMah: number) => number | null;
}

export function compareFlight(est: WindpathEstimate, f: FlightSummary | null, live: { wp: number | null; pos: { lat: number; lon: number } | null; now: number | null }, opts: CompareOptions = {}): Comparison {
  const pts = est.points;
  const totalKm = est.totalKm;
  const t0 = pts[0]?.eta ?? est.takeoffAt;
  const landed = !!f?.disarmedAt;
  const endUnknown = !!f && !landed && f.lostAt != null;
  const takeoffAt = f?.takeoffAt ?? null;
  const series = f?.series ?? [];

  // ---- courbe réelle le long de la mission ----
  const realMah: { x: number; y: number }[] = [];
  const realV: { x: number; y: number }[] = [];
  let maxX = 0;
  for (const s of series) {
    if (takeoffAt === null || s.t < takeoffAt) continue;
    const x = missionProgress(pts, s.wp, s.lat !== null && s.lon !== null ? { lat: s.lat, lon: s.lon } : null, s.phase);
    // la position projetée peut reculer de quelques mètres (virage, vent) : la courbe reste croissante
    maxX = Math.max(maxX, x);
    realMah.push({ x: maxX, y: s.mah });
    if (s.v !== null) realV.push({ x: maxX, y: s.v });
  }
  if (landed && f) {
    realMah.push({ x: totalKm, y: f.mah });
  }
  const inAir = !!f && takeoffAt !== null && !landed && !endUnknown;
  // fin non observée : position et consommation de la dernière donnée (la position actuelle est celle du drone posé)
  const progressKm = landed ? totalKm : endUnknown ? maxX : inAir
    ? Math.max(maxX, missionProgress(pts, live.wp, live.pos, series[series.length - 1]?.phase ?? 'croisiere'))
    : 0;

  // ---- tableau des points ----
  const rows: CompareRow[] = pts.map((p, i) => {
    const estRel = p.eta - t0;
    let pass: CompareRow['pass'] = null;
    if (f && takeoffAt !== null) {
      if (i === 0) pass = { t: takeoffAt, mah: series.find((s) => s.t >= takeoffAt)?.mah ?? 0, v: f.voltageStart, delayS: 0 };
      else if (i === pts.length - 1 && landed) pass = { t: f.disarmedAt!, mah: f.mah, v: f.voltageEnd, delayS: Math.round((f.disarmedAt! - takeoffAt - estRel) / 1000) };
      else {
        const wp = f.passes.find((q) => q.seq === p.seq);
        if (wp) pass = { t: wp.t, mah: wp.mah, v: wp.v, delayS: Math.round((wp.t - takeoffAt - estRel) / 1000) };
      }
    }
    const deltaPct = pass && p.cumMah > 500 ? ((pass.mah - p.cumMah) / p.cumMah) * 100 : null;
    return { seq: p.seq, name: p.name, km: p.km, drop: p.drop, estMah: p.cumMah, estV: p.v, estRel, pass, deltaPct };
  });
  const currentRow = inAir ? Math.max(0, rows.findIndex((r) => r.km > progressKm - 1e-6 && !r.pass)) : null;

  // ---- écart et projection ----
  const realNow = f ? (landed ? f.mah : series[series.length - 1]?.mah ?? null) : null;
  const estNow = f && takeoffAt !== null ? estAt(pts, progressKm) : null;
  const deviationPct = realNow !== null && estNow !== null && estNow > 1000 ? ((realNow - estNow) / estNow) * 100 : null;

  // rapport de la croisière : énergie réelle / estimée depuis la transition (le décollage est hors modèle de vent)
  let ratio: number | null = null;
  if (f && f.transitionAt !== null && realNow !== null && estNow !== null) {
    const atTr = series.find((s) => s.t >= f.transitionAt!);
    if (atTr) {
      const xTr = realMah.find((r) => r.y >= atTr.mah)?.x ?? 0;
      const estTr = estAt(pts, xTr) ?? 0;
      if (estNow - estTr > MIN_CRUISE_MAH) ratio = (realNow - atTr.mah) / (estNow - estTr);
    }
  }
  if (ratio === null && deviationPct !== null) ratio = 1 + deviationPct / 100;
  ratio = ratio === null ? null : Math.min(2, Math.max(0.5, ratio));

  const estTotal = est.totalMah;
  let projectedMah: number | null = null;
  if (landed && f) projectedMah = f.mah;
  else if (realNow !== null && estNow !== null) projectedMah = realNow + Math.max(0, estTotal - estNow) * (ratio ?? 1);
  else if (!f || takeoffAt === null) projectedMah = estTotal;

  // énergie VTOL : mesurée (MAL3 : capteurs ; MAL2.2 : ESC) sinon calibration WindPath
  const vt = est.vtolUnmetered;
  let vtolTotal: number;
  if (f && f.vtolSource && takeoffAt !== null) {
    const landingPhase = f.phases.find((p) => p.id === 'atterrissage');
    const landingDone = landingPhase?.vtolMah ?? 0;
    vtolTotal = landed ? f.vtolMah : f.vtolMah + Math.max(0, vt.landing - landingDone);
  } else vtolTotal = vt.takeoff + vt.landing;
  const projectedTotalMah = projectedMah === null ? null : projectedMah + vtolTotal;
  const cap = est.capacityMah;
  const remainingPct = cap && projectedTotalMah !== null ? (1 - projectedTotalMah / cap) * 100 : null;
  const marginPct = cap && projectedTotalMah !== null ? (1 - (projectedTotalMah * (1 + est.reserveFraction)) / cap) * 100 : null;
  const reserveLimitMah = cap ? cap / (1 + est.reserveFraction) - vtolTotal : null;

  // ---- tension : décalage mesuré / courbe, appliqué à la tension mini d'atterrissage projetée ----
  let voltageBiasV: number | null = null;
  if (opts.voltageAt && f) {
    const cruise = series.filter((s) => (s.phase === 'croisiere' || s.phase === 'retour') && s.v !== null && s.a !== null).slice(-60);
    if (cruise.length >= 10) {
      const diffs = cruise.map((s) => { const v = opts.voltageAt!(s.mah, s.a); return v === null ? null : s.v! - v; }).filter((d): d is number => d !== null);
      if (diffs.length) voltageBiasV = diffs.reduce((a, b) => a + b, 0) / diffs.length;
    }
  }
  let projectedLandingMinV: number | null = est.landingMinV;
  if (landed && f) projectedLandingMinV = f.phases.filter((p) => p.id === 'atterrissage').reduce<number | null>((m, p) => (p.vEnd !== null && (m === null || p.vEnd < m) ? p.vEnd : m), null) ?? f.voltageMin?.v ?? null;
  else if (projectedMah !== null && opts.landingMinVoltage) {
    const lastLeg = pts.length > 1 ? pts[pts.length - 1].cumMah - pts[pts.length - 2].cumMah : 0;
    const v = opts.landingMinVoltage(Math.max(0, projectedMah - Math.min(lastLeg, 100)));
    if (v !== null) projectedLandingMinV = v + (voltageBiasV ?? 0);
  }

  // ---- horaire ----
  let delayS: number | null = null;
  let projectedLandingAt: number | null = null;
  if (f && takeoffAt !== null && pts.length) {
    const lastPass = [...rows].reverse().find((r) => r.pass && r !== rows[0]);
    if (landed || endUnknown) {
      delayS = lastPass?.pass?.delayS ?? null;
      projectedLandingAt = f.disarmedAt;
    } else {
      const nowRel = (live.now ?? series[series.length - 1]?.t ?? takeoffAt) - takeoffAt;
      delayS = Math.round((nowRel - etaAt(pts, progressKm, t0)) / 1000);
      projectedLandingAt = takeoffAt + (pts[pts.length - 1].eta - t0) + delayS * 1000;
    }
  } else if (pts.length) projectedLandingAt = null;

  // ---- courbes ----
  const estMahCurve = pts.map((p) => ({ x: p.km, y: p.cumMah }));
  const estVCurve = pts.filter((p) => p.v !== null).map((p) => ({ x: p.km, y: p.v! }));
  const projMah = !landed && realNow !== null && projectedMah !== null && progressKm < totalKm
    ? [{ x: progressKm, y: realNow }, { x: totalKm, y: projectedMah }]
    : [];

  // ---- alertes ----
  const reasons: Comparison['reasons'] = [];
  // vol terminé sans atterrissage observé : plus d'alerte (rien à corriger en vol)
  if (!endUnknown) {
  // pas d'alarme sur les premiers km : quelques centaines de mAh d'écart y font vite +20 %
  if (deviationPct !== null && f?.transitionAt != null && (estNow ?? 0) >= MIN_ALERT_MAH) {
    if (deviationPct > DEVIATION_DANGER_PCT) reasons.push({ level: 'danger', text: `consommation +${Math.round(deviationPct)} % (+${Math.round(realNow! - estNow!).toLocaleString('fr-FR')} mAh) au-dessus de l'estimation` });
    else if (deviationPct > DEVIATION_WARN_PCT) reasons.push({ level: 'warn', text: `consommation +${Math.round(deviationPct)} % (+${Math.round(realNow! - estNow!).toLocaleString('fr-FR')} mAh) au-dessus de l'estimation` });
  }
  if (marginPct !== null && !landed) {
    if (marginPct < 0) reasons.push({ level: 'danger', text: `réserve de ${Math.round(est.reserveFraction * 100)} % entamée à l'atterrissage (projection)` });
    else if (marginPct < MARGIN_WARN_PCT) reasons.push({ level: 'warn', text: `marge projetée faible : ${Math.round(marginPct)} % après réserve` });
  }
  if (projectedLandingMinV !== null && !landed) {
    if (projectedLandingMinV < est.failsafeV) reasons.push({ level: 'danger', text: `tension mini d'atterrissage projetée ${n1(projectedLandingMinV)} V, sous le failsafe ${n1(est.failsafeV)} V : remise des gaz (RTL) probable` });
    else if (projectedLandingMinV < est.failsafeV + LANDING_V_WARN_MARGIN) reasons.push({ level: 'warn', text: `tension mini d'atterrissage projetée ${n1(projectedLandingMinV)} V, proche du failsafe ${n1(est.failsafeV)} V` });
  }
  }
  const level: Level = reasons.some((r) => r.level === 'danger') ? 'danger' : reasons.length ? 'warn' : 'ok';

  return {
    rows, totalKm, progressKm, currentRow, estNow, realNow, deviationPct, ratio,
    projectedMah, projectedTotalMah, remainingPct, marginPct, projectedLandingMinV, voltageBiasV,
    delayS, projectedLandingAt, reserveLimitMah,
    curves: { estMah: estMahCurve, realMah, projMah, estV: estVCurve, realV },
    level, reasons, landed, endUnknown,
  };
}

/**
 * Décollage d'un vol dont le suivi a commencé drone déjà armé (et sans état gardé à reprendre) : début du suivi moins
 * le temps prévu par WindPath pour arriver au point de la mission où était le drone. ~40 s d'écart sur un tlog réel.
 */
export function estimateTakeoff(est: WindpathEstimate, f: FlightSummary): number | null {
  if (est.points.length < 2) return null;
  const s0 = f.series.find((s) => s.lat !== null && s.lon !== null && s.wp !== null);
  if (!s0) return null;
  const x = missionProgress(est.points, s0.wp, { lat: s0.lat!, lon: s0.lon! }, s0.phase === 'sol' ? 'croisiere' : s0.phase);
  return Math.round(s0.t - etaAt(est.points, x, est.points[0].eta));
}

/** Estimation pendant une perte de liaison télémétrie (rien n'est mesuré) */
export interface LossEstimate {
  /** durée de la coupure (s) */
  lostS: number;
  /** position probable le long de la mission prévue (km) */
  km: number;
  /** coordonnées de cette position probable (sur la route prévue) */
  lat: number;
  lon: number;
  /** prochain point probable */
  nextName: string | null;
  /** consommation probable de la batterie principale (mAh, compteur depuis l'armement) */
  mah: number;
  /** l'heure d'atterrissage prévue (avec le retard d'avant la coupure) est dépassée */
  landingDue: boolean;
}

/**
 * Pendant une perte de liaison, la comparaison reste figée à la dernière donnée. On estime où le drone en est
 * en supposant qu'il continue le plan WindPath au même rythme (retard d'avant la coupure inchangé), et ce
 * qu'il a consommé de plus (estimation du plan × rapport réel / estimé de la croisière). Indicatif seulement.
 */
export function estimateDuringLoss(est: WindpathEstimate, cmp: Comparison, lostAt: number, takeoffAt: number, now: number): LossEstimate | null {
  const pts = est.points;
  if (pts.length < 2 || cmp.realNow === null || cmp.landed) return null;
  const t0 = pts[0].eta;
  const plannedNow = lostAt - takeoffAt - (cmp.delayS ?? 0) * 1000 + (now - lostAt);
  const last = pts[pts.length - 1];
  let km = last.km;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].eta - t0 < plannedNow) continue;
    const a = pts[i - 1], b = pts[i];
    const f = Math.min(1, Math.max(0, (plannedNow - (a.eta - t0)) / Math.max(1, b.eta - a.eta)));
    km = a.km + (b.km - a.km) * f;
    break;
  }
  km = Math.max(km, cmp.progressKm);
  // coordonnées : interpolées sur le tronçon de la route prévue qui contient ce km
  let lat = last.lat, lon = last.lon;
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].km < km) continue;
    const a = pts[i - 1], b = pts[i];
    const f = b.km > a.km ? Math.min(1, Math.max(0, (km - a.km) / (b.km - a.km))) : 1;
    lat = a.lat + (b.lat - a.lat) * f;
    lon = a.lon + (b.lon - a.lon) * f;
    break;
  }
  const add = Math.max(0, (estAt(pts, km) ?? 0) - (estAt(pts, cmp.progressKm) ?? 0)) * (cmp.ratio ?? 1);
  const next = pts.find((p) => p.km > km + 1e-6) ?? null;
  return {
    lostS: Math.max(0, (now - lostAt) / 1000),
    km,
    lat,
    lon,
    nextName: next ? next.name || `WP ${next.seq}` : null,
    mah: cmp.realNow + add,
    landingDue: plannedNow >= last.eta - t0,
  };
}
