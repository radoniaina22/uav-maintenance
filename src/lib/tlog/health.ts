// Santé du drone en vol : vibrations, saturations de l'accéléromètre, estimateur de navigation (EKF) et moteurs VTOL.
// Seuils calibrés sur les journaux réels (2026-12) :
//  - vibrations : < 30 m/s² = bon (recommandation ArduPilot), > 60 = problème. En croisière ~6 m/s² (MAL3), mais
//    45-90 m/s² pendant la transition et à l'arrêt des moteurs VTOL (normal) : on ne juge qu'en croisière établie,
//    sur une moyenne glissante de 30 s ;
//  - EKF : variance normalisée, 0,06 en croisière ; le compas seul monte à 0,5-0,68 pendant ~70 s en croisière sur un
//    vol normal (perturbation magnétique du moteur de croisière). Comme ArduPilot (FS_EKF_THRESH 0,8 : au moins deux
//    variances parmi compas / vitesse / position), le compas seul ne déclenche pas d'alerte ; sa durée élevée est gardée ;
//  - MAL3 (un capteur de courant par bras, 2 moteurs chacun) : écart entre bras 2-13 % en vol stationnaire normal
//    (montée en régime des 10 premières secondes exclue : un bras démarre avant l’autre) ;
//    au crash du MAL3 il est monté à 25-45 % pendant ~35 s avant l'impact, puis > 80 % ;
//  - MAL2.2 (télémétrie des ESC 5-8) : écart propre au drone et constant sur 17 vols (ESC 5 ≈ +40 %, ESC 6 ≈ −35 %
//    de la moyenne) : chaque moteur est comparé à la signature habituelle du drone (vols précédents), pas à zéro.
import { MSG, batteryStatus, ekfStatus, escTelemetry, vibration } from './mavlink.ts';
import type { TlogPacket } from './mavlink.ts';
import type { PhaseId } from './flight.ts';

export type HealthLevel = 'ok' | 'warn' | 'danger';
export type HealthKind = 'vibration' | 'saturation' | 'ekf' | 'bras' | 'moteurs';

export const HEALTH_LIMITS = {
  vibWarn: 30,
  vibDanger: 60,
  /** moyenne des vibrations sur cette durée (s) */
  vibWindowS: 30,
  /** croisière établie : temps après le début de la phase avant de juger les vibrations (s) */
  vibSettleS: 20,
  ekfWarn: 0.5,
  ekfDanger: 0.8,
  /** durée minimale au-dessus du seuil (s) */
  ekfHoldS: 5,
  /** vol stationnaire : temps de montée en régime ignoré au début de chaque stationnaire (s) */
  hoverSettleS: 10,
  /** vol stationnaire : courant VTOL total au-dessus (A) */
  hoverA: 60,
  /** MAL3 : fenêtre de comparaison des deux bras (s) et seuils d'écart (%) */
  armWindowS: 10,
  armWarnPct: 15,
  armDangerPct: 30,
  /**
   * MAL2.2 : fenêtre de comparaison des moteurs (s) et écart d'un moteur à sa signature habituelle (points de %).
   * Sur 17 vols normaux, l'écart max sur 20 s est de 32 points (10 s : 46, trop bruité) : seuils au-dessus.
   */
  motorWindowS: 20,
  motorWarnPts: 40,
  motorDangerPts: 55,
  /** saturations de l'accéléromètre en 10 s au-delà desquelles l'alerte est rouge */
  clipDanger: 20,
};

export interface HealthAlert {
  kind: HealthKind;
  level: 'warn' | 'danger';
  /** texte affiché */
  text: string;
  /** texte dit par la voix (nombres en toutes lettres pour Piper) */
  speech: string;
}

export interface HealthEvent { t: number; kind: HealthKind; level: 'warn' | 'danger'; text: string }

/** signature habituelle des moteurs VTOL d'un drone : écart (%) de chaque moteur à la moyenne en stationnaire */
export interface MotorBaseline { deviation: number[]; flights: number }

/** résumé gardé avec le vol (table flight_health) */
export interface HealthSummary {
  version: 1;
  /** vibration max (m/s²) en croisière (moyenne 30 s) et sur tout le vol (pointe) */
  vibCruiseMax: number | null;
  vibPeak: number | null;
  /** saturations de l'accéléromètre en vol, et au contact du sol (choc d'atterrissage) */
  clipFlight: number;
  clipLanding: number;
  /** pointe de vibration dans les 5 s autour du posé (choc) */
  landingVibPeak: number | null;
  ekfMax: number | null;
  ekfMaxField: string | null;
  /** secondes de vol avec la variance du compas au-dessus de 0,5 */
  compassHighSeconds: number;
  /** MAL3 : écart entre bras en stationnaire (%) */
  armImbalanceP95: number | null;
  armImbalanceMax: number | null;
  /** MAL2.2 : écart moyen de chaque moteur à la moyenne en stationnaire (%), températures max (°C) */
  motorDeviation: number[] | null;
  motorTempMax: number[] | null;
  /** écart max d'un moteur à sa signature habituelle (points de %) */
  motorDeltaMax: number | null;
  hoverSeconds: number;
  events: HealthEvent[];
}

interface Sample { t: number; v: number }

/** fenêtre glissante de valeurs horodatées (ms) */
class Window<T extends { t: number }> {
  items: T[] = [];
  private spanMs: number;
  constructor(spanMs: number) { this.spanMs = spanMs; }
  push(x: T) {
    this.items.push(x);
    const lim = x.t - this.spanMs;
    let i = 0;
    while (i < this.items.length && this.items[i].t < lim) i++;
    if (i) this.items.splice(0, i);
  }
  clear() { this.items = []; }
  get span() { return this.items.length > 1 ? this.items[this.items.length - 1].t - this.items[0].t : 0; }
}

const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const quantile = (a: number[], q: number) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))];
};
const fr = (v: number, d = 0) => v.toFixed(d).replace('.', ',');
const EKF_FIELDS: Record<string, string> = { velocity: 'vitesse', posHoriz: 'position horizontale', posVert: 'position verticale', compass: 'compas' };

/** contexte du vol, donné par le FlightTracker */
export interface HealthContext {
  armed: boolean | null;
  phase: PhaseId;
}

export class HealthMonitor {
  // dernières valeurs (affichage)
  vib: { x: number; y: number; z: number; t: number } | null = null;
  vibMean: number | null = null;
  ekf: { velocity: number; posHoriz: number; posVert: number; compass: number; t: number } | null = null;
  /** courant par bras (MAL3), A */
  arms: { a: number[]; t: number } | null = null;
  armImbalance: number | null = null;
  /** ESC des moteurs VTOL (MAL2.2) */
  motors: { current: number[]; rpm: number[]; temp: number[]; t: number } | null = null;
  /** écart (%) de chaque moteur à la moyenne, sur la fenêtre de stationnaire */
  motorDeviation: number[] | null = null;
  /** écart à la signature habituelle (points de %) */
  motorDelta: number[] | null = null;
  clipSinceArm = 0;
  baseline: MotorBaseline | null = null;

  private ctx: HealthContext = { armed: null, phase: 'sol' };
  /** début de la phase en cours (ms) */
  private phaseSince: number | null = null;
  private hoverLast: number | null = null;
  /** début du stationnaire en cours */
  private hoverStart: number | null = null;
  private vibWin = new Window<Sample>(HEALTH_LIMITS.vibWindowS * 1000);
  private clipWin = new Window<Sample>(10000);
  private clipLast: number | null = null;
  private ekfHigh: { warn: number | null; danger: number | null } = { warn: null, danger: null };
  private armWin = new Window<{ t: number; a: number[] }>(HEALTH_LIMITS.armWindowS * 1000);
  private escWin = new Window<{ t: number; c: number[] }>(HEALTH_LIMITS.motorWindowS * 1000);
  private armSensors: number[] = [];
  /** signature prise au premier stationnaire du vol, faute d'historique */
  private takeoffSignature: number[] | null = null;
  private levels = new Map<HealthKind, HealthAlert>();
  private sum = this.freshSummary();
  private armImbalances: number[] = [];
  private motorDevSamples: number[][] = [];
  private landingAt: number | null = null;
  /** armement du vol en cours (horloge des paquets) */
  private armedAt: number | null = null;
  /** résumés des vols précédents de la session (rejeu de plusieurs vols, vol suivant préparé avant l'enregistrement) */
  private past: { armedAt: number; summary: HealthSummary }[] = [];

  private freshSummary(): HealthSummary {
    return {
      version: 1, vibCruiseMax: null, vibPeak: null, clipFlight: 0, clipLanding: 0, landingVibPeak: null, ekfMax: null, ekfMaxField: null, compassHighSeconds: 0,
      armImbalanceP95: null, armImbalanceMax: null, motorDeviation: null, motorTempMax: null, motorDeltaMax: null, hoverSeconds: 0, events: [],
    };
  }

  /** à chaque paquet, avec le contexte du suivi de vol */
  push(p: TlogPacket, sysid: number | null, ctx: HealthContext) {
    if (sysid === null || p.sys !== sysid || p.comp !== 1) return;
    this.context(p.time, ctx);
    const d = p.payload;
    switch (p.msgId) {
      case MSG.VIBRATION: { const v = vibration(d); this.onVibration(p.time, v.x, v.y, v.z, v.clipping); break; }
      case MSG.EKF_STATUS_REPORT: this.onEkf(p.time, ekfStatus(d)); break;
      case MSG.BATTERY_STATUS: {
        const b = batteryStatus(d);
        if (b.id > 0 && b.current != null) this.onArm(p.time, b.id, b.current);
        break;
      }
      case MSG.ESC_TELEMETRY_5_TO_8: {
        const e = escTelemetry(d);
        this.onEsc(p.time, e.map((x) => x.current), e.map((x) => x.rpm), e.map((x) => x.temp));
        break;
      }
    }
  }

  /** nouveau vol : remet les compteurs à zéro (la signature habituelle est gardée) */
  startFlight(t: number | null = null) {
    if (this.armedAt !== null) {
      this.past.push({ armedAt: this.armedAt, summary: this.summary() });
      if (this.past.length > 10) this.past.shift();
    }
    this.armedAt = t;
    this.sum = this.freshSummary();
    this.clipSinceArm = 0;
    this.clipLast = null;
    this.armImbalances = [];
    this.motorDevSamples = [];
    this.takeoffSignature = null;
    this.landingAt = null;
    this.hoverLast = null;
    this.hoverStart = null;
    this.levels.clear();
    this.vibWin.clear();
    this.armWin.clear();
    this.escWin.clear();
  }

  context(t: number, ctx: HealthContext) {
    const wasArmed = this.ctx.armed;
    if (ctx.armed && !wasArmed) this.startFlight(t);
    if (!ctx.armed && wasArmed) this.landingAt = t;
    if (ctx.phase !== this.ctx.phase || this.phaseSince === null) this.phaseSince = t;
    this.ctx = { ...ctx };
  }

  private get airborne() { return !!this.ctx.armed && this.ctx.phase !== 'sol' && this.ctx.phase !== 'pose'; }
  private get cruiseSettled() {
    return this.ctx.phase === 'croisiere' || this.ctx.phase === 'retour';
  }

  onVibration(t: number, x: number, y: number, z: number, clipping: number) {
    this.vib = { x, y, z, t };
    const v = Math.max(x, y, z);
    if (this.ctx.armed) this.sum.vibPeak = Math.max(this.sum.vibPeak ?? 0, v);
    // posé : descente VTOL finale et 10 s après le désarmement (le choc d'un atterrissage dur tombe là)
    const nearLanding = this.ctx.phase === 'atterrissage' || (this.landingAt !== null && t - this.landingAt < 10000 && t >= this.landingAt);
    if (nearLanding) this.sum.landingVibPeak = Math.max(this.sum.landingVibPeak ?? 0, v);
    // saturations
    if (this.clipLast !== null && clipping > this.clipLast) {
      const n = clipping - this.clipLast;
      if (nearLanding) this.sum.clipLanding += n;
      else if (this.airborne) {
        this.sum.clipFlight += n;
        this.clipSinceArm += n;
        this.clipWin.push({ t, v: n });
      }
    }
    this.clipLast = clipping;
    // moyenne en croisière établie seulement (transition et arrêt des moteurs VTOL vibrent beaucoup, normalement)
    if (this.cruiseSettled && t - (this.phaseSince ?? t) > HEALTH_LIMITS.vibSettleS * 1000) {
      this.vibWin.push({ t, v });
      if (this.vibWin.span > 10000) {
        this.vibMean = mean(this.vibWin.items.map((s) => s.v));
        this.sum.vibCruiseMax = Math.max(this.sum.vibCruiseMax ?? 0, this.vibMean);
      }
    } else {
      this.vibWin.clear();
      this.vibMean = null;
    }
    // alertes
    const vm = this.vibMean;
    if (vm != null && vm > HEALTH_LIMITS.vibWarn) {
      const danger = vm > HEALTH_LIMITS.vibDanger;
      this.raise(t, { kind: 'vibration', level: danger ? 'danger' : 'warn', text: `Vibrations ${fr(vm)} m/s² (moyenne 30 s)`,
        speech: `${danger ? 'Alerte' : 'Attention'} : vibrations élevées, ${Math.round(vm)} mètres par seconde carrée.` });
    } else this.clear('vibration');
    const recentClip = this.clipWin.items.filter((s) => t - s.t < 10000).reduce((a, s) => a + s.v, 0);
    if (this.airborne && !nearLanding && recentClip > 0) {
      const danger = recentClip > HEALTH_LIMITS.clipDanger;
      this.raise(t, { kind: 'saturation', level: danger ? 'danger' : 'warn', text: `Saturation de l'accéléromètre : ${recentClip} en 10 s`,
        speech: `${danger ? 'Alerte' : 'Attention'} : saturation de l'accéléromètre.` });
    } else this.clear('saturation');
  }

  onEkf(t: number, e: { velocity: number; posHoriz: number; posVert: number; compass: number }) {
    const prev = this.ekf;
    this.ekf = { ...e, t };
    const fields = Object.entries({ velocity: e.velocity, posHoriz: e.posHoriz, posVert: e.posVert, compass: e.compass });
    const [field, max] = fields.reduce((a, b) => (b[1] > a[1] ? b : a));
    if (this.airborne && (this.sum.ekfMax == null || max > this.sum.ekfMax)) { this.sum.ekfMax = max; this.sum.ekfMaxField = field; }
    if (this.airborne && prev && e.compass > HEALTH_LIMITS.ekfWarn && t - prev.t < 2000) this.sum.compassHighSeconds += (t - prev.t) / 1000;
    // navigation (vitesse, positions) : alerte seule ; compas : seulement s'il s'ajoute à une autre variance > 0,8
    const nav = Object.entries({ velocity: e.velocity, posHoriz: e.posHoriz, posVert: e.posVert });
    const [navField, navMax] = nav.reduce((a, b) => (b[1] > a[1] ? b : a));
    const failsafeLike = [e.compass, e.velocity, e.posHoriz].filter((x) => x > HEALTH_LIMITS.ekfDanger).length >= 2;
    const hold = HEALTH_LIMITS.ekfHoldS * 1000;
    this.ekfHigh.warn = navMax > HEALTH_LIMITS.ekfWarn ? this.ekfHigh.warn ?? t : null;
    this.ekfHigh.danger = failsafeLike || navMax > 1 ? this.ekfHigh.danger ?? t : null;
    const danger = this.ekfHigh.danger !== null && t - this.ekfHigh.danger >= hold;
    const warn = this.ekfHigh.warn !== null && t - this.ekfHigh.warn >= hold;
    const shown = danger && failsafeLike ? field : navField;
    if (this.airborne && (danger || warn)) {
      this.raise(t, { kind: 'ekf', level: danger ? 'danger' : 'warn', text: `Estimateur de navigation : ${EKF_FIELDS[shown]} ${fr(danger && failsafeLike ? max : navMax, 2)}`,
        speech: `${danger ? 'Alerte' : 'Attention'} : estimateur de navigation dégradé, ${EKF_FIELDS[shown]}.` });
    } else if (navMax < HEALTH_LIMITS.ekfWarn && !failsafeLike) this.clear('ekf');
  }

  /** MAL3 : courant d'un bras VTOL (instances 1 et 2 de BATTERY_STATUS) */
  onArm(t: number, id: number, current: number) {
    this.armSensors[id - 1] = current;
    const a = this.armSensors.slice(0, 2);
    if (a.length < 2 || a.some((x) => x == null)) return;
    this.arms = { a: [...a], t };
    const total = a[0] + a[1];
    if (!this.ctx.armed || total < HEALTH_LIMITS.hoverA) {
      this.armWin.clear();
      this.armImbalance = null;
      this.hoverStart = null;
      this.clear('bras');
      return;
    }
    this.countHover(t);
    this.hoverStart ??= t;
    // montée en régime et décollage du sol : ignorés
    if (t - this.hoverStart < HEALTH_LIMITS.hoverSettleS * 1000) return;
    this.armWin.push({ t, a: [...a] });
    if (this.armWin.span < HEALTH_LIMITS.armWindowS * 800) return;
    const m0 = mean(this.armWin.items.map((s) => s.a[0]));
    const m1 = mean(this.armWin.items.map((s) => s.a[1]));
    const imb = (Math.abs(m0 - m1) / ((m0 + m1) / 2)) * 100;
    this.armImbalance = imb;
    this.armImbalances.push(imb);
    if (imb > HEALTH_LIMITS.armWarnPct) {
      const danger = imb > HEALTH_LIMITS.armDangerPct;
      const hi = m0 > m1 ? 1 : 2;
      this.raise(t, { kind: 'bras', level: danger ? 'danger' : 'warn', text: `Bras VTOL déséquilibrés : ${fr(imb)} % (bras ${hi} plus chargé)`,
        speech: `${danger ? 'Alerte' : 'Attention'} : déséquilibre des moteurs de sustentation, ${Math.round(imb)} pour cent.` });
    } else this.clear('bras');
  }

  /** MAL2.2 : ESC des 4 moteurs VTOL (5 à 8) */
  onEsc(t: number, current: number[], rpm: number[], temp: number[]) {
    this.motors = { current, rpm, temp, t };
    const total = current.reduce((s, x) => s + x, 0);
    if (!this.ctx.armed || total < HEALTH_LIMITS.hoverA) {
      this.escWin.clear();
      this.motorDeviation = null;
      this.motorDelta = null;
      this.hoverStart = null;
      this.clear('moteurs');
      return;
    }
    this.countHover(t);
    this.hoverStart ??= t;
    if (t - this.hoverStart < HEALTH_LIMITS.hoverSettleS * 1000) return;
    this.escWin.push({ t, c: current });
    this.sum.motorTempMax = temp.map((x, i) => Math.max(this.sum.motorTempMax?.[i] ?? 0, x));
    if (this.escWin.span < HEALTH_LIMITS.motorWindowS * 800) return;
    const m = [0, 1, 2, 3].map((i) => mean(this.escWin.items.map((s) => s.c[i])));
    const avg = mean(m);
    const dev = m.map((x) => ((x - avg) / avg) * 100);
    this.motorDeviation = dev;
    this.motorDevSamples.push(dev);
    // référence : vols précédents du drone, sinon le premier stationnaire de ce vol
    if (!this.takeoffSignature && this.escWin.span >= HEALTH_LIMITS.motorWindowS * 1000 - 1000) this.takeoffSignature = dev;
    const ref = this.baseline && this.baseline.flights >= 3 ? this.baseline.deviation : this.takeoffSignature;
    if (!ref) return;
    const delta = dev.map((x, i) => x - ref[i]);
    this.motorDelta = delta;
    const worst = delta.reduce((a, x, i) => (Math.abs(x) > Math.abs(delta[a]) ? i : a), 0);
    const w = delta[worst];
    this.sum.motorDeltaMax = Math.max(this.sum.motorDeltaMax ?? 0, Math.abs(w));
    if (Math.abs(w) > HEALTH_LIMITS.motorWarnPts) {
      const danger = Math.abs(w) > HEALTH_LIMITS.motorDangerPts;
      this.raise(t, { kind: 'moteurs', level: danger ? 'danger' : 'warn',
        text: `Moteur VTOL ${worst + 5} : ${w > 0 ? '+' : '−'}${fr(Math.abs(w))} points par rapport à d'habitude`,
        speech: `${danger ? 'Alerte' : 'Attention'} : le moteur ${worst + 5} ${w > 0 ? 'consomme plus' : 'consomme moins'} que d'habitude.` });
    } else this.clear('moteurs');
  }

  private countHover(t: number) {
    if (this.hoverLast !== null && t > this.hoverLast && t - this.hoverLast < 2000) this.sum.hoverSeconds += (t - this.hoverLast) / 1000;
    this.hoverLast = t;
  }

  private raise(t: number, a: HealthAlert) {
    const prev = this.levels.get(a.kind);
    this.levels.set(a.kind, a);
    if (!prev || prev.level !== a.level) {
      this.sum.events.push({ t, kind: a.kind, level: a.level, text: a.text });
      if (this.sum.events.length > 100) this.sum.events.shift();
    }
  }

  private clear(kind: HealthKind) { this.levels.delete(kind); }

  /** événements d'alerte du vol en cours (ou du dernier vol) */
  get events(): HealthEvent[] { return this.sum.events; }

  /** signature de référence des moteurs VTOL : vols précédents du drone (3 au moins), sinon premier stationnaire du vol */
  get motorReference(): { deviation: number[]; source: 'historique' | 'vol'; flights: number } | null {
    if (this.baseline && this.baseline.flights >= 3) return { deviation: this.baseline.deviation, source: 'historique', flights: this.baseline.flights };
    return this.takeoffSignature ? { deviation: this.takeoffSignature, source: 'vol', flights: 0 } : null;
  }

  /** alertes en cours */
  get alerts(): HealthAlert[] { return [...this.levels.values()]; }

  get level(): HealthLevel | null {
    const a = this.alerts;
    if (a.some((x) => x.level === 'danger')) return 'danger';
    if (a.length) return 'warn';
    return this.vib || this.ekf ? 'ok' : null;
  }

  /** résumé du vol armé à cet instant (à 10 s près : même horloge que le suivi de vol), null si inconnu */
  summaryFor(armedAt: number): HealthSummary | null {
    if (this.armedAt !== null && Math.abs(this.armedAt - armedAt) < 10000) return this.summary();
    return this.past.find((x) => Math.abs(x.armedAt - armedAt) < 10000)?.summary ?? null;
  }

  /** résumé du vol (à enregistrer) */
  summary(): HealthSummary {
    const s = { ...this.sum, events: [...this.sum.events] };
    s.armImbalanceP95 = quantile(this.armImbalances, 0.95);
    s.armImbalanceMax = this.armImbalances.length ? Math.max(...this.armImbalances) : null;
    s.motorDeviation = this.motorDevSamples.length ? [0, 1, 2, 3].map((i) => quantile(this.motorDevSamples.map((d) => d[i]), 0.5)!) : null;
    s.hoverSeconds = Math.round(s.hoverSeconds);
    return s;
  }
}

/** signature habituelle d'un drone à partir des résumés de ses vols précédents (médiane par moteur) */
export function motorBaseline(previous: (HealthSummary | null)[]): MotorBaseline | null {
  const devs = previous.map((s) => s?.motorDeviation).filter((d): d is number[] => !!d && d.length === 4);
  if (!devs.length) return null;
  return { deviation: [0, 1, 2, 3].map((i) => quantile(devs.map((d) => d[i]), 0.5)!), flights: devs.length };
}

// ---------------------------------------------------------------------------------------------
// Constats après le vol : chacun peut proposer un ordre de travail (table flight_health, work_orders.source_code)

export interface HealthFinding {
  /** code stable (un seul OT par constat et par vol) */
  code: string;
  level: 'info' | 'warn' | 'danger';
  title: string;
  detail: string;
  /** OT proposé */
  workOrder: { title: string; kind: 'inspection' | 'corrective'; priority: 'normale' | 'haute' | 'urgente' } | null;
}

/**
 * Seuils des constats, calibrés sur les journaux réels (2026-12) : pointe de vibration au posé 22-68 m/s² sur 17 vols
 * normaux du MAL2.2 (159 m/s² et 78 saturations au crash du MAL3) ; écart médian d'un moteur VTOL à la signature
 * habituelle ≤ 13 points sur ces vols ; ESC 47-64 °C ; écart entre bras du MAL3 ~13 % (p95) sur un vol normal.
 */
export const FINDING_LIMITS = {
  landingVib: 100,
  landingClip: 5,
  cruiseVib: HEALTH_LIMITS.vibWarn,
  motorDriftPts: 20,
  motorTempC: 75,
  armP95Pct: 20,
};

export function healthFindings(s: HealthSummary, baseline: MotorBaseline | null): HealthFinding[] {
  const out: HealthFinding[] = [];
  const kinds = new Set(s.events.map((e) => e.kind));
  const worst = (k: HealthKind) => (s.events.some((e) => e.kind === k && e.level === 'danger') ? 'danger' : 'warn');
  if ((s.landingVibPeak ?? 0) > FINDING_LIMITS.landingVib || s.clipLanding >= FINDING_LIMITS.landingClip) {
    out.push({
      code: 'atterrissage_dur', level: 'danger', title: 'Atterrissage dur probable',
      detail: `Pointe de vibration au posé ${fr(s.landingVibPeak ?? 0)} m/s² (normal 20-70), ${s.clipLanding} saturation(s) de l'accéléromètre.`,
      workOrder: { title: 'Inspection après atterrissage dur : train, bras VTOL, hélices, fixations', kind: 'inspection', priority: 'haute' },
    });
  }
  if ((s.vibCruiseMax ?? 0) > FINDING_LIMITS.cruiseVib || kinds.has('vibration')) {
    const danger = (s.vibCruiseMax ?? 0) > HEALTH_LIMITS.vibDanger;
    out.push({
      code: 'vibrations', level: danger ? 'danger' : 'warn', title: 'Vibrations élevées en croisière',
      detail: `Moyenne 30 s jusqu'à ${fr(s.vibCruiseMax ?? 0, 1)} m/s² (bon < ${HEALTH_LIMITS.vibWarn}).`,
      workOrder: { title: 'Vibrations en croisière : contrôler hélice et moteur de croisière, fixation de l\'autopilote', kind: 'inspection', priority: danger ? 'haute' : 'normale' },
    });
  }
  if (s.clipFlight > 0 || kinds.has('saturation')) {
    out.push({
      code: 'saturation', level: worst('saturation') === 'danger' || s.clipFlight > HEALTH_LIMITS.clipDanger ? 'danger' : 'warn',
      title: "Saturation de l'accéléromètre en vol", detail: `${s.clipFlight} saturation(s) hors atterrissage.`,
      workOrder: { title: "Saturations de l'accéléromètre : contrôler l'amortissement et la fixation de l'autopilote", kind: 'inspection', priority: 'normale' },
    });
  }
  if (kinds.has('ekf')) {
    out.push({
      code: 'ekf', level: worst('ekf'), title: 'Estimateur de navigation dégradé',
      detail: `Variance max ${fr(s.ekfMax ?? 0, 2)} (${EKF_FIELDS[s.ekfMaxField ?? ''] ?? s.ekfMaxField ?? '?'}).`,
      workOrder: { title: 'EKF dégradé en vol : contrôler GPS, compas (calibration) et capteurs', kind: 'inspection', priority: worst('ekf') === 'danger' ? 'haute' : 'normale' },
    });
  }
  if ((s.armImbalanceP95 ?? 0) > FINDING_LIMITS.armP95Pct || kinds.has('bras')) {
    out.push({
      code: 'bras_vtol', level: worst('bras') === 'danger' || (s.armImbalanceP95 ?? 0) > HEALTH_LIMITS.armDangerPct ? 'danger' : 'warn',
      title: 'Bras VTOL déséquilibrés en stationnaire',
      detail: `Écart entre bras ${fr(s.armImbalanceP95 ?? 0)} % (p95), max ${fr(s.armImbalanceMax ?? 0)} %.`,
      workOrder: { title: 'Déséquilibre des bras VTOL : contrôler moteurs, hélices et ESC du bras le plus chargé', kind: 'inspection', priority: 'haute' },
    });
  }
  if (s.motorDeviation && baseline && baseline.flights >= 3) {
    s.motorDeviation.forEach((d, i) => {
      const drift = d - baseline.deviation[i];
      if (Math.abs(drift) <= FINDING_LIMITS.motorDriftPts) return;
      out.push({
        code: `moteur_${i + 5}`, level: 'warn', title: `Moteur VTOL ${i + 5} inhabituel`,
        detail: `Part du courant ${d > 0 ? '+' : '−'}${fr(Math.abs(d))} % contre ${baseline.deviation[i] > 0 ? '+' : '−'}${fr(Math.abs(baseline.deviation[i]))} % d'habitude (${baseline.flights} vols) : ${drift > 0 ? 'consomme plus' : 'consomme moins'}.`,
        workOrder: { title: `Moteur VTOL ${i + 5} : contrôler moteur, hélice et ESC (consommation inhabituelle)`, kind: 'inspection', priority: 'normale' },
      });
    });
  } else if (kinds.has('moteurs')) {
    out.push({
      code: 'moteurs_vtol', level: worst('moteurs'), title: 'Moteurs VTOL inhabituels en vol',
      detail: 'Un moteur s\'est écarté de sa part habituelle pendant le vol (voir les alertes).',
      workOrder: { title: 'Moteurs VTOL : contrôler moteurs, hélices et ESC', kind: 'inspection', priority: 'normale' },
    });
  }
  (s.motorTempMax ?? []).forEach((c, i) => {
    if (c <= FINDING_LIMITS.motorTempC) return;
    out.push({
      code: `temp_esc_${i + 5}`, level: 'warn', title: `ESC ${i + 5} chaud`, detail: `${fr(c)} °C (habituel 45-65 °C).`,
      workOrder: { title: `ESC ${i + 5} chaud (${fr(c)} °C) : contrôler ventilation et moteur`, kind: 'inspection', priority: 'normale' },
    });
  });
  return out;
}
