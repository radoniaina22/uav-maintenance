// Enregistrement des vols créés par l'application GCS (page Pilotage).
//  - Chaque vol a une clé tlog (carte de vol + heure de décollage) : save_tlog_flight ne le crée qu'une fois,
//    même si l'envoi est rejoué ou fait depuis deux postes.
//  - Sans réseau, l'envoi est mis en file d'attente sur le poste (localStorage) et rejoué automatiquement.
//  - Avec le vol sont gardés l'estimation WindPath (flight_plan_estimates) et la mission complète prévue / réelle
//    (flight_windpath_records), vent mesuré par le drone compris : c'est le rapport WindPath joint au CRM ; et la santé
//    du drone mesurée en vol (flight_health : vibrations, EKF, moteurs VTOL, constats proposant des OT).
import { useEffect, useState } from 'react';
import { gcsLog } from './gcsLog';
import { supabase } from './supabase';
import type { FlightSummary, Sample } from './tlog/flight';
import { mgDate, mgTime } from './tlog/flightFields';
import { estimateRow } from './windpath';
import type { PlanEstimate, WindpathRecord, WindpathRecordPoint } from './windpath';
import type { WindpathEstimate } from './windpathEngine';
import type { HealthFinding, HealthSummary } from './tlog/health';

const QUEUE_KEY = 'uav.gcs.queue';
const SAVED_KEY = 'uav.gcs.saved';
const QUEUE_EVENT = 'uav-gcs-queue';

/** Clé du vol dans le tlog : carte de vol (sinon sysid) + décollage à la minute (heure de Madagascar) */
export function tlogKey(f: FlightSummary): string {
  const t = Math.round((f.takeoffAt ?? f.armedAt) / 60000) * 60000;
  const who = f.vehicle.boardUid ? f.vehicle.boardUid.replace(/ /g, '') : `sysid${f.vehicle.sysid}`;
  return `${who}|${mgDate(t)} ${mgTime(t).slice(0, 5)}`;
}

/** Clé locale (affichage « déjà enregistré » sur ce poste) */
export const flightKey = (droneId: string, f: FlightSummary) => `${droneId}|${f.takeoffAt ?? f.armedAt}`;

export function savedFlightId(key: string): string | null {
  try { return (JSON.parse(localStorage.getItem(SAVED_KEY) ?? '{}') as Record<string, string>)[key] ?? null; } catch { return null; }
}
export function rememberSaved(key: string, id: string) {
  try {
    const all = JSON.parse(localStorage.getItem(SAVED_KEY) ?? '{}') as Record<string, string>;
    all[key] = id;
    localStorage.setItem(SAVED_KEY, JSON.stringify(all));
  } catch { /* stockage indisponible */ }
}

// ---------------------------------------------------------------------------------------------
// Envoi

export interface SaveJob {
  /** clé tlog (unique en base) */
  key: string;
  /** clé locale, pour retrouver le vol enregistré sur ce poste */
  localKey: string;
  /** libellé court pour l'affichage de la file d'attente */
  label: string;
  data: Record<string, unknown>;
  pilots: string[];
  estimate: PlanEstimate | null;
  record: WindpathRecord | null;
  /** santé du drone mesurée en vol (table flight_health) ; absent des travaux mis en attente par une ancienne version */
  health?: { summary: HealthSummary; findings: HealthFinding[] } | null;
  queuedAt: number;
}

export interface SaveResult { id: string; created: boolean; manual: boolean }

/** Erreur de réseau (hors ligne, serveur injoignable) : l'envoi pourra être rejoué */
export function isNetworkError(message: string): boolean {
  return (typeof navigator !== 'undefined' && navigator.onLine === false)
    || /failed to fetch|fetch failed|networkerror|network request failed|load failed|err_internet|err_network|timed? ?out/i.test(message);
}

export async function submitJob(job: SaveJob): Promise<SaveResult> {
  const { data, error } = await supabase.rpc('save_tlog_flight', { p_key: job.key, p_data: job.data, p_pilot_ids: job.pilots });
  if (error) throw Object.assign(new Error(error.message), { network: isNetworkError(error.message) });
  const r = data as { id: string; created: boolean; manual?: boolean };
  const res = { id: r.id, created: r.created, manual: !!r.manual };
  rememberSaved(job.localKey, res.id);
  // estimation et mission WindPath (rejouables : upsert) ; jamais sur un vol saisi à la main
  if (!res.manual) {
    if (job.estimate) {
      const { error: e1 } = await supabase.from('flight_plan_estimates').upsert(estimateRow(res.id, job.estimate));
      if (e1) console.warn('Estimation WindPath non enregistrée :', e1.message);
    }
    if (job.record) {
      const { error: e2 } = await supabase.from('flight_windpath_records').upsert({ flight_id: res.id, record: job.record });
      if (e2) console.warn('Mission WindPath non enregistrée :', e2.message);
    }
    if (job.health) {
      const { error: e3 } = await supabase.from('flight_health').upsert({ flight_id: res.id, summary: job.health.summary, findings: job.health.findings });
      if (e3) console.warn('Santé du vol non enregistrée :', e3.message);
    }
  }
  return res;
}

// ---------------------------------------------------------------------------------------------
// File d'attente hors ligne

export function queuedJobs(): SaveJob[] {
  try { return JSON.parse(localStorage.getItem(QUEUE_KEY) ?? '[]') as SaveJob[]; } catch { return []; }
}
function writeQueue(jobs: SaveJob[]) {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(jobs)); } catch { /* stockage plein ou indisponible */ }
  window.dispatchEvent(new Event(QUEUE_EVENT));
}
export function enqueue(job: SaveJob) {
  writeQueue([...queuedJobs().filter((j) => j.key !== job.key), job]);
}
export const isQueued = (localKey: string) => queuedJobs().some((j) => j.localKey === localKey);

let flushing = false;
/** Rejoue la file : chaque vol envoyé en sort ; une erreur autre que réseau est gardée (et signalée) */
export async function flushQueue(): Promise<{ sent: number; errors: string[] }> {
  if (flushing) return { sent: 0, errors: [] };
  flushing = true;
  let sent = 0;
  const errors: string[] = [];
  try {
    for (const job of queuedJobs()) {
      try {
        await submitJob(job);
        writeQueue(queuedJobs().filter((j) => j.key !== job.key));
        sent++;
        gcsLog('info', `File d'attente : vol ${job.label} envoyé`);
      } catch (e) {
        if ((e as { network?: boolean }).network) break; // toujours hors ligne : on réessaiera
        errors.push(`${job.label} : ${(e as Error).message}`);
        gcsLog('error', `File d'attente : vol ${job.label} refusé : ${(e as Error).message}`);
      }
    }
  } finally {
    flushing = false;
  }
  return { sent, errors };
}

/** Vols en attente d'envoi, et rejeu automatique (retour du réseau, toutes les 30 s) */
export function useSaveQueue() {
  const [jobs, setJobs] = useState<SaveJob[]>(queuedJobs);
  const [errors, setErrors] = useState<string[]>([]);
  useEffect(() => {
    const refresh = () => setJobs(queuedJobs());
    const tryFlush = () => { if (queuedJobs().length) void flushQueue().then((r) => { setErrors(r.errors); refresh(); }); };
    window.addEventListener(QUEUE_EVENT, refresh);
    window.addEventListener('online', tryFlush);
    const timer = window.setInterval(tryFlush, 30000);
    tryFlush();
    return () => { window.removeEventListener(QUEUE_EVENT, refresh); window.removeEventListener('online', tryFlush); window.clearInterval(timer); };
  }, []);
  return { jobs, errors };
}

// ---------------------------------------------------------------------------------------------
// Estimation et mission WindPath gardées avec le vol

const hmOf = (t: number) => mgTime(t).slice(0, 5);
const r = (v: number | null | undefined, d = 0) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

/** marge après réserve (%) prévue par WindPath, énergie VTOL comprise */
export function estimateMarginPct(est: WindpathEstimate): number | null {
  const vt = est.vtolUnmetered.takeoff + est.vtolUnmetered.landing;
  return est.capacityMah ? r((1 - ((est.totalMah + vt) * (1 + est.reserveFraction)) / est.capacityMah) * 100, 1) : null;
}

/** Ligne flight_plan_estimates : horaires ramenés au décollage réel */
export function planEstimate(est: WindpathEstimate, takeoffAt: number): PlanEstimate {
  const base = est.points[0].eta;
  const dropPt = est.points.find((p) => p.drop);
  const lastPt = est.points[est.points.length - 1];
  const winds = est.points.map((p) => p.windMs).filter((w): w is number => w != null);
  const gusts = est.points.map((p) => p.gust).filter((w): w is number => w != null);
  return {
    planId: null,
    missionName: 'Mission lue dans le tlog',
    waypointCount: est.points.length,
    distanceKm: r(est.totalKm, 2),
    takeoffTime: hmOf(takeoffAt),
    dropTime: dropPt ? hmOf(takeoffAt + dropPt.eta - base) : null,
    landingTime: hmOf(takeoffAt + lastPt.eta - base),
    durationMin: Math.round((lastPt.eta - base) / 60000),
    consumptionMah: Math.round(est.totalMah),
    voltageEndV: r(est.finalV, 2),
    marginPct: estimateMarginPct(est),
    windMs: winds.length ? r(winds.reduce((s, w) => s + w, 0) / winds.length, 1) : null,
    windDirectionDeg: meanDir(est.points.map((p) => ({ speed: p.windMs, dir: p.windDir }))),
    maxWindMs: winds.length ? Math.max(...winds) : null,
    maxGustMs: gusts.length ? Math.max(...gusts) : null,
    payloadKg: est.payloadKg,
    capacityMah: est.capacityMah,
    windCheckedAt: new Date(est.computedAt).toISOString(),
  };
}

/** direction moyenne (pondérée par la vitesse) d'une liste de vents */
function meanDir(xs: { speed: number | null; dir: number | null }[]): number | null {
  let x = 0, y = 0, n = 0;
  for (const w of xs) {
    if (w.speed == null || w.dir == null) continue;
    const a = (w.dir * Math.PI) / 180;
    x += w.speed * Math.sin(a); y += w.speed * Math.cos(a); n++;
  }
  return n && (x || y) ? Math.round(((Math.atan2(x, y) * 180) / Math.PI + 360) % 360) % 360 : null;
}

/** vent mesuré par le drone entre deux instants (moyenne vectorielle des échantillons à 1 Hz) */
export function measuredWind(series: Sample[], from: number, to: number): { ms: number; dir: number | null } | null {
  const xs = series.filter((s) => s.t >= from && s.t <= to && s.windSpeed != null);
  if (!xs.length) return null;
  const ms = xs.reduce((s, x) => s + x.windSpeed!, 0) / xs.length;
  return { ms, dir: meanDir(xs.map((x) => ({ speed: x.windSpeed, dir: x.windDir ?? null }))) };
}

/**
 * Vent prévu par WindPath et vent mesuré par le drone sur chaque tronçon (celui qui arrive au point),
 * pendant le vol (tronçons déjà parcourus) ou après l'atterrissage.
 */
export function legWinds(est: WindpathEstimate, f: FlightSummary | null): Map<number, { ms: number; dir: number | null }> {
  const out = new Map<number, { ms: number; dir: number | null }>();
  if (!f?.takeoffAt) return out;
  let prevT = f.takeoffAt;
  for (const p of est.points) {
    const pass = f.passes.find((x) => x.seq === p.seq);
    if (!pass) continue;
    const w = measuredWind(f.series, prevT, pass.t);
    if (w) out.set(p.seq, w);
    prevT = pass.t;
  }
  return out;
}

/** Mission complète prévue / réelle, au format du rapport WindPath joint au CRM */
export function windpathRecord(est: WindpathEstimate, f: FlightSummary): WindpathRecord | null {
  if (f.takeoffAt === null || !est.points.length) return null;
  const t0 = f.takeoffAt, base = est.points[0].eta;
  const winds = legWinds(est, f);
  const lastPt = est.points[est.points.length - 1];
  const points: WindpathRecordPoint[] = est.points.map((p) => {
    // départ = décollage ; point d'atterrissage = désarmement (le drone ne signale pas ce dernier point atteint)
    const pass = f.passes.find((x) => x.seq === p.seq)
      ?? (p === est.points[0] ? { t: t0, mah: 0, v: f.voltageStart }
        : p === lastPt && f.disarmedAt !== null ? { t: f.disarmedAt, mah: f.mah, v: f.voltageEnd } : null);
    const mw = winds.get(p.seq) ?? null;
    return {
      n: p.label, name: p.name, lat: r(p.lat, 6), lon: r(p.lon, 6), alt: r(p.alt), phases: p.phases, drop: p.drop,
      eta: t0 + p.eta - base, pass: pass?.t ?? null, passAuto: false,
      windMs: r(p.windMs, 1), windDir: r(p.windDir), gust: r(p.gust, 1),
      groundSpeed: r(p.groundSpeedMs, 1), currentA: r(p.currentA, 1),
      estLegMah: r(p.legMah), estCumMah: r(p.cumMah),
      realCumMah: pass ? r(pass.mah) : null, mahAuto: false,
      estV: r(p.v, 2), realV: pass?.v != null ? r(pass.v, 2) : null, vAuto: false,
      measuredWindMs: mw ? r(mw.ms, 1) : null, measuredWindDir: mw ? r(mw.dir) : null,
    };
  });
  const lastPassed = [...points].reverse().find((p) => p.pass != null && p.eta != null);
  const winds2 = points.map((p) => p.windMs).filter((w): w is number => w != null);
  const gusts = points.map((p) => p.gust).filter((w): w is number => w != null);
  return {
    v: 1,
    source: 'gcs',
    capturedAt: Date.now(),
    missionName: 'Mission lue dans le tlog (application GCS)',
    planId: null,
    takeoffPlanned: hmOf(t0),
    capacityMah: r(est.capacityMah),
    batteryType: est.batteryType,
    departureVoltage: r(est.departureV, 2),
    payloadKg: r(est.payloadKg, 2),
    cruiseSpeedMs: r(est.cruiseSpeedMs, 1),
    reservePct: Math.round(est.reserveFraction * 100),
    windCheckedAt: est.computedAt,
    summary: {
      distanceKm: r(est.totalKm, 2), estimatedMah: Math.round(est.totalMah), finalVoltage: r(est.finalV, 2),
      landingMinVoltage: r(est.landingMinV, 2), marginPct: estimateMarginPct(est),
      durationMin: Math.round((est.points[est.points.length - 1].eta - base) / 60000),
      maxWindMs: winds2.length ? Math.max(...winds2) : null, maxGustMs: gusts.length ? Math.max(...gusts) : null,
      delayS: lastPassed ? Math.round((lastPassed.pass! - lastPassed.eta!) / 1000) : null,
    },
    points,
  };
}
