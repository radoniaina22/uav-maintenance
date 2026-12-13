// Vérification des vols du poste GCS : les tlog de Mission Planner des derniers jours sont relus et comparés à la base
// en ligne. Elle repère les vols jamais enregistrés (bilan non envoyé, application fermée) et ceux enregistrés avec de
// fausses heures (suivi commencé en vol, armement au sol pris pour le vol). Cas réels : MAL3 12/12/2026 12:13 absent,
// MAL2.2 11/12/2026 enregistré 14:25:23 → 14:25:23 au lieu de 12:53 → 14:25.
// Chaque fichier n'est analysé qu'une fois (résultat gardé sur le poste selon sa taille et sa date de modification).
import { supabase, unwrap } from './supabase';
import type { Drone } from './types';
import { FlightTracker } from './tlog/flight';
import type { FlightSummary } from './tlog/flight';
import { TlogReader } from './tlog/mavlink';
import { gcsBridge } from './tlog/source';
import type { TlogFileInfo } from './tlog/source';
import { isGroundCycle, toFlightFields } from './tlog/flightFields';
import { queuedJobs, tlogKey } from './gcsFlights';

const CACHE_KEY = 'uav.gcs.check.files';
const RESULT_KEY = 'uav.gcs.check.result';
const IGNORED_KEY = 'uav.gcs.check.ignored';
export const CHECK_EVENT = 'uav-gcs-check';
const CHUNK = 4 * 1024 * 1024;
/** écart toléré sur les heures (les vols corrigés à la main sont souvent à la minute) */
const TIME_TOL_S = 120;
/** version du format gardé : changer si l'analyse du tlog change (les fichiers sont alors relus) */
const CACHE_VERSION = 1;

/** résumé de vol sans les séries (gardé sur le poste) */
export type LiteFlight = Omit<FlightSummary, 'series' | 'passes' | 'events' | 'phases'>;
const lite = ({ series: _s, passes: _p, events: _e, phases: _ph, ...rest }: FlightSummary): LiteFlight => rest;
export const asSummary = (l: LiteFlight): FlightSummary => ({ ...l, series: [], passes: [], events: [], phases: [] });

interface FileCache { v: number; size: number; mtimeMs: number; flights: LiteFlight[] }
type Cache = Record<string, FileCache>;
const readCache = (): Cache => { try { return JSON.parse(localStorage.getItem(CACHE_KEY) ?? '{}') as Cache; } catch { return {}; } };
const writeCache = (c: Cache) => { try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); } catch { /* stockage plein : on relira */ } };

export interface Progress { done: number; total: number; file: string | null }
export interface Analysis {
  dir: string;
  files: TlogFileInfo[];
  flights: { f: LiteFlight; file: string }[];
  /** fichiers tenus par Mission Planner (connexion en cours) : lus plus tard */
  busy: string[];
  errors: string[];
}

const pause = () => new Promise((r) => setTimeout(r, 0));

/**
 * Lit les tlog des `days` derniers jours. Les fichiers d'un même dossier sont enchaînés dans le même suivi quand un vol
 * continue d'un fichier au suivant (Mission Planner reconnecté en vol), comme scripts/tlog-analyze.ts.
 */
export async function analyzeTlogs(days: number, onProgress?: (p: Progress) => void): Promise<Analysis> {
  const bridge = gcsBridge();
  if (!bridge?.tlogList || !bridge.tlogRead) throw new Error("Cette version de l'application ne sait pas lire les tlog (0.6.6 ou plus récente nécessaire).");
  const { dir, files } = await bridge.tlogList(days);
  const cache = readCache();
  const next: Cache = {};
  const out: Analysis = { dir, files, flights: [], busy: [], errors: [] };
  const total = files.reduce((s, f) => s + f.size, 0);
  let done = 0;
  const groups = new Map<string, TlogFileInfo[]>();
  for (const f of files) groups.set(f.dir, [...(groups.get(f.dir) ?? []), f]);
  for (const group of groups.values()) {
    group.sort((a, b) => a.name.localeCompare(b.name));
    let tracker: FlightTracker | null = null;
    for (const file of group) {
      const c = cache[file.path];
      if (!tracker && c && c.v === CACHE_VERSION && c.size === file.size && c.mtimeMs === file.mtimeMs) {
        next[file.path] = c;
        out.flights.push(...c.flights.map((f) => ({ f, file: file.name })));
        done += file.size;
        onProgress?.({ done, total, file: file.name });
        continue;
      }
      const t: FlightTracker = tracker ?? new FlightTracker();
      const before = t.flights.length;
      const reader = new TlogReader();
      let busy = false;
      try {
        for (let off = 0; off < file.size; off += CHUNK) {
          const r = await bridge.tlogRead(file.path, off, CHUNK);
          if ('busy' in r) { busy = true; break; }
          if (!r.bytes.length) break;
          for (const p of reader.push(r.bytes)) t.push(p);
          done += r.bytes.length;
          onProgress?.({ done, total, file: file.name });
          await pause();
        }
      } catch (e) {
        out.errors.push(`${file.name} : ${(e as Error).message}`);
        tracker = null;
        continue;
      }
      if (busy) { out.busy.push(file.name); tracker = null; continue; }
      const found = t.flights.slice(before).map(lite);
      out.flights.push(...found.map((f) => ({ f, file: file.name })));
      // vol encore en cours à la fin du fichier : il continue peut-être dans le suivant (rien de gardé)
      if (t.current()) tracker = t;
      else {
        next[file.path] = { v: CACHE_VERSION, size: file.size, mtimeMs: file.mtimeMs, flights: found };
        tracker = null;
      }
    }
    if (tracker?.current()) {
      const n = tracker.flights.length;
      tracker.end();
      out.flights.push(...tracker.flights.slice(n).map((f) => ({ f: lite(f), file: group[group.length - 1].name })));
    }
  }
  writeCache(next);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Comparaison avec la base

export interface DbFlight {
  id: string; drone_id: string; flight_date: string; takeoff_time: string; landing_time: string | null;
  distance_km: number | null; voltage_start_v: number | null; tlog_key: string | null; status: string; source: string;
}

export type CheckStatus = 'ok' | 'ecart' | 'manquant' | 'attente' | 'inconnu';

export interface CheckRow {
  key: string;
  file: string;
  f: LiteFlight;
  drone: Drone | null;
  status: CheckStatus;
  db: DbFlight | null;
  diffs: string[];
}

const sec = (hms: string) => { const [h, m, s] = hms.split(':').map(Number); return h * 3600 + m * 60 + (s || 0); };
const hm = (hms: string | null) => (hms ? hms.slice(0, 5) : '—');
const fr = (x: number, d = 1) => x.toFixed(d).replace('.', ',');
const uid = (s: string | null | undefined) => (s ?? '').replace(/\s/g, '').toUpperCase();

/**
 * Drone d'un vol du tlog : carte de vol, sinon sysid MAVLink, sinon nom MAL<sysid> (comme le cockpit). Les drones du
 * drone port du poste passent d'abord : un administrateur voit aussi « MAL2 » d'un autre port à côté de « MAL2.2 ».
 */
export function droneOf(f: LiteFlight, drones: Drone[], portId: string | null = null): Drone | null {
  const board = uid(f.vehicle.boardUid);
  const list = portId ? [...drones].sort((a, b) => Number(b.drone_port_id === portId) - Number(a.drone_port_id === portId)) : drones;
  return (board ? list.find((d) => uid(d.autopilot_uid) === board) : null)
    ?? list.find((d) => d.mavlink_sysid === f.vehicle.sysid)
    ?? list.find((d) => new RegExp(`^MAL${f.vehicle.sysid}(\\D|$)`, 'i').test(d.code))
    ?? null;
}

/** compare les vols des tlog à la base (vols des drones reconnus, sur la période des fichiers) */
export async function compareWithDb(a: Analysis, portId: string | null = null): Promise<CheckRow[]> {
  const drones = unwrap(await supabase.from('drones').select('*')) as Drone[];
  const items = a.flights
    .filter(({ f }) => !isGroundCycle(asSummary(f)))
    .map(({ f, file }) => ({ f, file, ff: toFlightFields(asSummary(f)), key: tlogKey(asSummary(f)), drone: droneOf(f, drones, portId) }));
  const ids = [...new Set(items.map((x) => x.drone?.id).filter((x): x is string => !!x))];
  const dates = items.map((x) => x.ff.flight_date).sort();
  const db: DbFlight[] = ids.length && dates.length
    ? unwrap(await supabase.from('flights')
      .select('id, drone_id, flight_date, takeoff_time, landing_time, distance_km, voltage_start_v, tlog_key, status, source')
      .in('drone_id', ids).gte('flight_date', dates[0]).lte('flight_date', dates[dates.length - 1])) as DbFlight[]
    : [];
  const queued = new Set(queuedJobs().map((j) => j.key));

  const rows = items.map(({ f, file, ff, key, drone }): CheckRow => {
    const base = { key, file, f, drone, db: null, diffs: [] as string[] };
    if (!drone) return { ...base, status: 'inconnu' };
    let match = db.find((d) => d.tlog_key === key) ?? null;
    if (!match) {
      // même drone, même jour, périodes qui se chevauchent (un vol enregistré avec de fausses heures)
      const t0 = sec(ff.takeoff_time);
      const t1 = ff.landing_time ? sec(ff.landing_time) : f.lostAt ? t0 + (f.lostAt - (f.takeoffAt ?? f.armedAt)) / 1000 : t0;
      let best = -Infinity;
      for (const d of db) {
        if (d.drone_id !== drone.id || d.flight_date !== ff.flight_date) continue;
        const d0 = sec(d.takeoff_time);
        const d1 = d.landing_time ? sec(d.landing_time) : d0;
        const overlap = Math.min(t1, d1) - Math.max(t0, d0) + TIME_TOL_S;
        // le plus long chevauchement ; à égalité, le décollage le plus proche
        const score = overlap - Math.abs(t0 - d0) * 0.01;
        if (overlap >= 0 && score > best) { best = score; match = d; }
      }
    }
    if (!match) return { ...base, status: queued.has(key) ? 'attente' : 'manquant' };
    const diffs: string[] = [];
    if (Math.abs(sec(match.takeoff_time) - sec(ff.takeoff_time)) > TIME_TOL_S) diffs.push(`décollage ${hm(match.takeoff_time)} en base, ${hm(ff.takeoff_time)} dans le tlog`);
    if (ff.landing_time && match.landing_time && Math.abs(sec(match.landing_time) - sec(ff.landing_time)) > TIME_TOL_S) {
      diffs.push(`atterrissage ${hm(match.landing_time)} en base, ${hm(ff.landing_time)} dans le tlog`);
    }
    const dist = match.distance_km == null ? null : Number(match.distance_km);
    if (dist != null && Math.abs(dist - ff.distance_km) > Math.max(3, ff.distance_km * 0.1)) {
      diffs.push(`distance ${fr(dist)} km en base, ${fr(ff.distance_km)} km dans le tlog`);
    }
    const v = match.voltage_start_v == null ? null : Number(match.voltage_start_v);
    if (v != null && ff.voltage_start_v != null && Math.abs(v - ff.voltage_start_v) > 0.5) {
      diffs.push(`tension de départ ${fr(v, 2)} V en base, ${fr(ff.voltage_start_v, 2)} V dans le tlog`);
    }
    return { ...base, db: match, diffs, status: diffs.length ? 'ecart' : 'ok' };
  });
  return rows.sort((x, y) => (y.f.takeoffAt ?? y.f.armedAt) - (x.f.takeoffAt ?? x.f.armedAt));
}

// ---------------------------------------------------------------------------------------------
// Écarts masqués et dernier résultat (rappel discret dans le cockpit)

export function ignoredKeys(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(IGNORED_KEY) ?? '[]') as string[]); } catch { return new Set(); }
}
export function setIgnored(key: string, on: boolean) {
  const s = ignoredKeys();
  if (on) s.add(key); else s.delete(key);
  try { localStorage.setItem(IGNORED_KEY, JSON.stringify([...s])); } catch { /* stockage indisponible */ }
}

export interface CheckResult {
  at: number;
  days: number;
  /** vols à traiter : manquants et écarts non masqués */
  pending: number;
  missing: number;
  mismatched: number;
}

/** à appeler après une comparaison (ou un enregistrement / un écart masqué) : met à jour le rappel du cockpit */
export function storeResult(rows: CheckRow[], days: number) {
  const ign = ignoredKeys();
  const open = rows.filter((r) => !ign.has(r.key));
  const missing = open.filter((r) => r.status === 'manquant').length;
  const mismatched = open.filter((r) => r.status === 'ecart').length;
  const res: CheckResult = { at: Date.now(), days, pending: missing + mismatched, missing, mismatched };
  try { localStorage.setItem(RESULT_KEY, JSON.stringify(res)); } catch { /* stockage indisponible */ }
  window.dispatchEvent(new Event(CHECK_EVENT));
  return res;
}

export function lastResult(): CheckResult | null {
  try { return JSON.parse(localStorage.getItem(RESULT_KEY) ?? 'null') as CheckResult | null; } catch { return null; }
}

/** ouvre la fenêtre de vérification (une seule à la fois) */
export const openCheckWindow = () => { window.open('#/verification', 'gcs-verification'); };
