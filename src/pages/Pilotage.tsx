import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase, unwrap } from '../lib/supabase';
import { byPort, useApp } from '../lib/app';
import { useData } from '../lib/useData';
import type { Drone, QrfCause } from '../lib/types';
import { PHASE_LABELS, findDropPoint } from '../lib/tlog/flight';
import { legWinds, measuredWind, planEstimate, tlogKey, useSaveQueue } from '../lib/gcsFlights';
import { CHECK_EVENT, lastResult, openCheckWindow } from '../lib/flightCheck';
import { STALE_MS, useGpsShare, useLiveFlights } from '../lib/liveTraffic';
import { toLocalKm, trafficItems, trafficSpeech, worstTraffic } from '../lib/cockpitTraffic';
import type { OwnState } from '../lib/cockpitTraffic';
import { TrafficWeather, windCheck } from '../components/cockpit/TrafficWeather';
import type { Site, WindNow } from '../components/cockpit/TrafficWeather';
import type { GpsLive } from '../lib/liveTraffic';
import { PreflightList, checksLevel, preflightChecks } from '../components/cockpit/Preflight';
import { FlightTracker } from '../lib/tlog/flight';
import type { FlightEvent, FlightSnapshot, FlightSummary, PhaseId } from '../lib/tlog/flight';
import { ReplaySource, gcsBridge, startLive } from '../lib/tlog/source';
import type { GcsUpdate, PacketSink } from '../lib/tlog/source';
import { flightWarnings, isGroundCycle, mgTime, toFlightFields } from '../lib/tlog/flightFields';
import { DEVIATION_DANGER_PCT, DEVIATION_WARN_PCT, LANDING_V_WARN_MARGIN, MARGIN_WARN_PCT, compareFlight, estimateDuringLoss, estimateTakeoff } from '../lib/tlog/compare';
import type { Comparison } from '../lib/tlog/compare';
import { WindpathEngine, missionSignature } from '../lib/windpathEngine';
import type { WindpathEstimate } from '../lib/windpathEngine';
import { cardinal } from '../lib/format';
import {
  BudgetBar, CK, ChartLegend, CockpitChart, CurrentTape, DeviationTape, EnergyRing, Panel, Readout, VoltageTape, levelColor, num,
} from '../components/cockpit/instruments';
import type { CkLevel } from '../components/cockpit/instruments';
import {
  PrepForm, defaultPrep, flightKey, loadPrepRefs, packEnergy, prepProblems, prepSummary, saveTlogFlight, savedFlightId, useSavedFlight,
} from '../components/cockpit/FlightPrep';
import type { Prep, PrepRefs } from '../components/cockpit/FlightPrep';
import { PIPER_VOICES, onSpeaking, setVoiceSettings, speak, stopSpeaking, usePiperVoices, useVoiceSettings, voiceEngine } from '../lib/voice';
import { InstrumentFeed } from '../lib/tlog/instruments';
import { HealthMonitor, healthFindings, motorBaseline } from '../lib/tlog/health';
import type { HealthFinding, HealthSummary } from '../lib/tlog/health';
import { HealthFindings, HealthPanel } from '../components/cockpit/HealthPanel';
import { AnalogPanel } from '../components/cockpit/analog/AnalogPanel';
import type { AnalogInfo, AnalogSource } from '../components/cockpit/analog/engine';
import type { MissionItem } from '../lib/tlog/mavlink';
import { useGcsUi } from '../lib/gcs';
import { AccountMenu } from '../components/gcs/GcsAccounts';
import { LastPosition } from '../components/cockpit/LastPosition';
import { TrainingPanel } from '../components/cockpit/TrainingPanel';
import { FaultInjector } from '../lib/tlog/training';
import { noReturn } from '../lib/tlog/noReturn';
import { NoReturnBlock } from '../components/cockpit/NoReturnBlock';
import { gcsLog } from '../lib/gcsLog';
import { cachedLoad, useOfflineSince } from '../lib/offlineCache';
import { mergeTraffic, useLanBroadcast, useLanTraffic } from '../lib/lanTraffic';
import '../components/cockpit/cockpit.css';

/** Seuil du failsafe batterie (BATT_LOW_VOLT), identique à WindPath (LOW_BATTERY_FAILSAFE_V) */
const FAILSAFE_V = 38;
const DRONE_MAP_KEY = 'uav.gcs.drones';
const SPEEDS = [1, 10, 30, 100, Infinity];
/** au-delà, la liaison est signalée perdue (le drone envoie plusieurs paquets par seconde) */
const LINK_LOST_S = 5;

const hm = (t: number | null | undefined) => (t == null ? '--:--' : mgTime(t).slice(0, 5));
const hms = (t: number | null | undefined) => (t == null ? '--:--:--' : mgTime(t));
const chrono = (ms: number | null) => {
  if (ms == null || ms < 0) return '--:--';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
};
const signed = (v: number, d = 0) => {
  const r = Number(Math.abs(v).toFixed(d));
  return `${r === 0 ? '' : v > 0 ? '+' : '−'}${num(r, d)}`;
};
const delayText = (s: number | null) => {
  if (s == null) return '—';
  if (Math.abs(s) < 30) return "À L'HEURE";
  const m = Math.round(Math.abs(s) / 60);
  return `${m} MIN ${s > 0 ? 'DE RETARD' : "D'AVANCE"}`;
};

function readDroneMap(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(DRONE_MAP_KEY) ?? '{}'); } catch { return {}; }
}

/** une estimation calculée pour une date passée (rejeu) utilise la prévision du jour : même heure, aujourd'hui */
/**
 * Home du drone pour l'instrument HOME : ArduPlane le fixe à l'armement, donc la position à l'armement du vol
 * (sauf si le suivi a commencé drone déjà armé : position prise en vol), sinon le point 0 de la mission lue.
 */
const FLIGHT_SNAPSHOT = 'uav.gcs.flight';
function readFlightSnapshot(): FlightSnapshot | null {
  try { return JSON.parse(localStorage.getItem(FLIGHT_SNAPSHOT) ?? 'null') as FlightSnapshot | null; } catch { return null; }
}

function homeOf(flight: FlightSummary | null, mission: MissionItem[] | null): { lat: number; lon: number } | null {
  if (flight?.home && !flight.startedInFlight) return flight.home;
  const h = mission?.find((m) => m.seq === 0 && (m.lat || m.lon));
  return h ? { lat: h.lat, lon: h.lon } : null;
}

function todayAt(t: number): number {
  const d = new Date(t);
  const now = new Date();
  now.setHours(d.getHours(), d.getMinutes(), 0, 0);
  return now.getTime();
}

const STEPS: { id: PhaseId | 'largage'; label: string }[] = [
  { id: 'sol', label: 'Sol' },
  { id: 'decollage', label: 'Décollage' },
  { id: 'croisiere', label: 'Croisière' },
  { id: 'largage', label: 'Largage' },
  { id: 'retour', label: 'Retour' },
  { id: 'atterrissage', label: 'Atterrissage' },
  { id: 'pose', label: 'Posé' },
];


type EstState =
  | { status: 'idle' }
  | { status: 'calcul'; key: string }
  | { status: 'ok'; key: string; est: WindpathEstimate; atTakeoff: boolean }
  | { status: 'erreur'; key: string; message: string };

/** dernière estimation réussie, gardée sur le poste : reprise après un redémarrage de l'application sans internet */
const EST_STORE = 'uav.gcs.estimate';
/** au-delà, une estimation gardée n'est plus reprise (vent d'un autre moment de la journée) */
const EST_KEEP_MS = 12 * 3600_000;
interface KeptEstimate { base: string; est: WindpathEstimate; atTakeoff: boolean }
/** clé d'estimation sans le moment du calcul (sol / décollage) : même mission, même pack, même colis */
const estBase = (key: string) => key.slice(0, key.lastIndexOf('#'));
function readKeptEstimate(): KeptEstimate | null {
  try {
    const k = JSON.parse(localStorage.getItem(EST_STORE) ?? 'null') as KeptEstimate | null;
    return k?.est?.points?.length && Date.now() - k.est.computedAt < EST_KEEP_MS ? k : null;
  } catch { return null; }
}

/** a plus récente que b (versions x.y.z) */
const versionNewer = (a: string, b: string) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
  return false;
};

const devLevel = (d: number | null): CkLevel | null => (d == null ? null : d > DEVIATION_DANGER_PCT ? 'danger' : d > DEVIATION_WARN_PCT ? 'warn' : 'ok');

export default function Pilotage() {
  const { portFilter, pilot: myPilot, session, ports, myPort } = useApp();
  /** application GCS : compte du poste (changement de pilote au sol) ; null sur le site */
  const gcsUi = useGcsUi();
  const navigate = useNavigate();
  // copies locales (application GCS) : drones, préparation du vol et historique santé restent disponibles sans internet
  const drones = useData(() => cachedLoad(`drones.${portFilter || 'tous'}`, async () => unwrap(await byPort(supabase.from('drones').select('*'), portFilter).order('code')) as Drone[]), [portFilter]);
  const bridge = gcsBridge();
  const [mode, setMode] = useState<'direct' | 'rejeu'>(bridge ? 'direct' : 'rejeu');
  /** journal local : seulement le suivi en direct (pas les rejeux) */
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const tracker = useRef(new FlightTracker());
  /** dernières valeurs brutes pour les instruments analogiques (onglet Instruments) */
  const feed = useRef(new InstrumentFeed());
  /** santé du drone : vibrations, EKF, moteurs VTOL (onglet Santé) */
  const health = useRef(new HealthMonitor());
  const events = useRef<FlightEvent[]>([]);
  const files = useRef<string[]>([]);
  const replay = useRef<ReplaySource | null>(null);
  /** mode entraînement : pannes injectées dans les paquets du rejeu (null en direct) */
  const injector = useRef<FaultInjector | null>(null);
  const [showTraining, setShowTraining] = useState(false);
  const engine = useRef<WindpathEngine | null>(null);
  const [, setTick] = useState(0);
  const [status, setStatus] = useState<{ state: string; message: string } | null>(null);
  const [logDir, setLogDir] = useState<string | null>(null);
  const [droneMap, setDroneMap] = useState(readDroneMap);
  const [error, setError] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<EstState>({ status: 'idle' });
  const [fullscreen, setFullscreen] = useState(false);
  const [showTable, setShowTable] = useState(false);
  const [showPrep, setShowPrep] = useState(false);
  /** onglet affiché : vue de vol, ou trafic et météo */
  const [tab, setTab] = useState<'vol' | 'tw' | 'inst' | 'sante'>('vol');
  /** préparation en cours d'édition, et celle validée (utilisée pour l'estimation et l'enregistrement) */
  const [prep, setPrep] = useState<Prep | null>(null);
  const [applied, setApplied] = useState<Prep | null>(null);
  const [validated, setValidated] = useState(false);
  /** vol posé non enregistré que le pilote a mis de côté pour préparer le suivant (heure de décollage) */
  const [skippedFlight, setSkippedFlight] = useState('');
  /** mode essai choisi par le pilote (null = automatique : simulateur détecté) */
  const [testOverride, setTestOverride] = useState<boolean | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [sessionChoice, setSessionChoice] = useState('');
  const prepFor = useRef('');
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  const announced = useRef(new Map<string, { level: 'warn' | 'danger'; at: number; clearedAt: number | null; dangerAt: number | null }>());
  const allClear = useRef<{ pending: boolean; since: number | null }>({ pending: false, since: null });
  const reset = useCallback(() => {
    announced.current.clear();
    allClear.current = { pending: false, since: null };
    events.current = [];
    files.current = [];
    setEstimate({ status: 'idle' });
    setValidated(false);
    setSkippedFlight('');
    setTestOverride(null);
    setLinkError(null);
    setSessionChoice('');
    prepFor.current = '';
    injector.current = null;
    setShowTraining(false);
    feed.current = new InstrumentFeed();
    health.current = new HealthMonitor();
    tracker.current = new FlightTracker({
      onEvent: (e) => {
        if (modeRef.current === 'direct') gcsLog('info', `Vol : ${e.text}`);
        events.current.push(e);
        if (events.current.length > 300) events.current.splice(0, events.current.length - 300);
      },
    });
    // suivi en direct : vol en cours gardé sur ce poste, repris si le suivi recommence drone déjà armé
    if (modeRef.current === 'direct') tracker.current.offerResume(readFlightSnapshot());
  }, []);

  const sink = useMemo<PacketSink>(() => ({
    file: (name) => { files.current.push(name); },
    packet: (raw) => {
      // entraînement : paquet modifié (panne simulée) ou supprimé (perte de liaison simulée)
      const p = injector.current ? injector.current.apply(raw) : raw;
      if (!p) return;
      const tr = tracker.current;
      tr.push(p);
      feed.current.push(p, tr.sysid);
      health.current.push(p, tr.sysid, { armed: tr.armed, phase: tr.phase });
    },
  }), []);

  useEffect(() => {
    const id = setInterval(refresh, 500);
    return () => clearInterval(id);
  }, [refresh]);

  // le cockpit occupe toute la fenêtre : pas de défilement de la page derrière
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onFs = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    return () => { document.body.style.overflow = prev; document.removeEventListener('fullscreenchange', onFs); };
  }, []);

  useEffect(() => {
    if (mode !== 'direct' || !bridge) return;
    reset();
    void bridge.getConfig().then((c) => setLogDir(c.logDir ?? c.defaultLogDir));
    return startLive(bridge, sink, setStatus);
  }, [mode, bridge, reset, sink]);

  useEffect(() => () => { replay.current?.stop(); engine.current?.dispose(); }, []);

  const startReplay = (list: FileList | null) => {
    if (!list?.length) return;
    replay.current?.stop();
    reset();
    injector.current = new FaultInjector();
    const r = new ReplaySource(Array.from(list), sink, refresh);
    r.speed = replay.current?.speed ?? 30;
    replay.current = r;
    r.play();
  };

  const chooseDir = async () => {
    if (!bridge) return;
    try {
      const d = await bridge.chooseLogDir();
      if (d) { setLogDir(d); reset(); await bridge.stop(); await bridge.watch(); }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen?.().catch(() => undefined);
  };

  const t = tracker.current;
  const live = t.current();
  // un armement au sol (sans vol) ne remplace pas le bilan du dernier vol
  const lastFlight: FlightSummary | null = [...t.flights].reverse().find((x) => !isGroundCycle(x)) ?? null;
  const r = replay.current;
  const wallNow = mode === 'rejeu' ? (r?.simTime ?? t.wallTime()) : Date.now();

  // mode essai : simulateur détecté (ou choisi) → rien n'est écrit en base (vol, association, position partagée)
  const autoTest = t.simulated || t.boardMissing;
  // entraînement : dès qu'une panne a été simulée, le rejeu ne peut plus rien enregistrer
  const training = mode === 'rejeu' && !!injector.current?.used;
  const testMode = training || (testOverride ?? autoTest);

  // association drone ↔ autopilote : en base (carte de vol, sinon sysid), sinon choix mémorisé sur ce poste, sinon nom
  const keyUid = t.boardUid ? `uid:${t.boardUid}` : null;
  const keySys = t.sysid !== null ? `sysid:${t.sysid}` : null;
  const byBoard = t.boardUid ? drones.data?.find((d) => d.autopilot_uid === t.boardUid) ?? null : null;
  const bySysid = !testMode && t.sysid !== null && !t.boardUid ? drones.data?.find((d) => d.mavlink_sysid === t.sysid) ?? null : null;
  const guessed = useMemo(() => {
    if (t.sysid === null || !drones.data || testMode) return null;
    const re = new RegExp(`^MAL${t.sysid}(\\D|$)`, 'i');
    return drones.data.find((d) => re.test(d.code))?.id ?? null;
  }, [t.sysid, drones.data, testMode]);
  const localChoice = (keyUid && droneMap[keyUid]) || (keySys && droneMap[keySys]) || '';
  // choix fait pendant cette session, puis la base (carte de vol), puis l'ancien choix gardé sur ce poste
  const droneId = sessionChoice || byBoard?.id || localChoice || bySysid?.id || guessed || '';
  const drone = drones.data?.find((d) => d.id === droneId) ?? null;
  // santé : résumés des vols précédents du drone (signature habituelle des moteurs VTOL)
  const healthHistory = useData(async () => (!drone ? [] : cachedLoad(`sante.${drone.id}`, async () => {
    if (!drone) return [];
    const fl = unwrap(await supabase.from('flights').select('id, tlog_key').eq('drone_id', drone.id)
      .order('flight_date', { ascending: false }).order('takeoff_time', { ascending: false }).limit(30)) as { id: string; tlog_key: string | null }[];
    if (!fl.length) return [];
    const rows = unwrap(await supabase.from('flight_health').select('flight_id, summary').in('flight_id', fl.map((x) => x.id))) as { flight_id: string; summary: HealthSummary }[];
    return rows.map((r) => ({ key: fl.find((x) => x.id === r.flight_id)?.tlog_key ?? null, summary: r.summary }));
  })), [drone?.id]);
  health.current.baseline = motorBaseline((healthHistory.data ?? []).map((x) => x.summary));
  /** carte de vol reconnue (true), différente de celle enregistrée pour ce drone (false), inconnue (null) */
  const boardKnown = drone && t.boardUid ? (drone.autopilot_uid ? drone.autopilot_uid === t.boardUid : null) : null;
  const linkAutopilot = useCallback(async (id: string) => {
    if (!id || !t.boardUid || testMode) return;
    const { error: e } = await supabase.rpc('link_autopilot', { p_drone: id, p_uid: t.boardUid, p_sysid: t.sysid });
    setLinkError(e ? `Association drone / carte de vol non enregistrée en base : ${e.message}` : null);
    if (!e) void drones.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t.boardUid, t.sysid, testMode]);
  const setDrone = (id: string) => {
    const next = { ...droneMap };
    if (keyUid) next[keyUid] = id;
    if (keySys) next[keySys] = id;
    setDroneMap(next);
    try { localStorage.setItem(DRONE_MAP_KEY, JSON.stringify(next)); } catch { /* stockage indisponible */ }
    setSessionChoice(id);
    void linkAutopilot(id);
  };
  // choix fait avant que l'association soit gardée en base (ancienne version) : reporté une fois en base
  useEffect(() => {
    if (localChoice && drone && t.boardUid && !testMode && drone.autopilot_uid !== t.boardUid && !byBoard) void linkAutopilot(localChoice);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localChoice, drone?.autopilot_uid, t.boardUid, testMode]);

  // Au sol après un vol, un nouveau plan lu ouvre la préparation du vol suivant : tout de suite si le vol posé est
  // enregistré, sinon quand le pilote passe au suivant (le bilan non enregistré ne disparaît pas tout seul).
  const lastKey = lastFlight ? String(lastFlight.takeoffAt ?? lastFlight.armedAt) : '';
  const newPlan = !live && !!lastFlight && !!t.missionItems?.length && missionSignature(t.missionItems) !== missionSignature(lastFlight.mission);
  const lastSaved = !!(drone && lastFlight && savedFlightId(flightKey(drone.id, lastFlight)));
  const nextFlight = newPlan && (lastSaved || skippedFlight === lastKey);
  const flight: FlightSummary | null = live ?? (nextFlight ? null : lastFlight);
  /** rang du vol affiché (stable de la préparation au bilan) : change quand on passe au vol suivant */
  const slot = t.flights.length - (!live && flight ? 1 : 0);

  // préparation du vol : listes du drone port et valeurs proposées (mission, dernier vol, compte connecté)
  const refs = useData<PrepRefs | null>(async () => (drone ? cachedLoad(`preparation.${drone.id}`, () => loadPrepRefs(drone)) : null), [drone?.id]);
  const missionForPrep = live?.mission ?? flight?.mission ?? t.missionItems;
  // le pilote connecté en fait partie : après un changement de pilote au sol, les propositions sont refaites pour lui
  const prepKey = refs.data && drone ? `${drone.id}|${slot}|${missionSignature(missionForPrep)}|${myPilot?.id ?? ''}` : '';
  useEffect(() => {
    if (!prepKey || !refs.data || prepKey === prepFor.current) return;
    // nouvelle mission, autre drone ou vol suivant : nouvelles propositions, sauf si le pilote a déjà validé pour ce vol
    const sameFlight = prepFor.current.split('|').slice(0, 2).join('|') === `${drone?.id}|${slot}`;
    if (validated && sameFlight) { prepFor.current = prepKey; return; }
    prepFor.current = prepKey;
    if (!sameFlight) setValidated(false);
    const d = defaultPrep(refs.data, missionForPrep, myPilot?.id ?? null);
    setPrep(d);
    setApplied(d);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prepKey, refs.data]);
  const validatePrep = () => { if (prep) { setApplied(prep); setValidated(true); setShowPrep(false); } };
  const energy = packEnergy(refs.data, applied?.packId ?? '');
  const appliedKg = applied?.payloadKg ? Number(applied.payloadKg.replace(',', '.')) : null;

  // ---- estimation WindPath automatique (au sol, puis au décollage réel) ----
  const mission = flight?.mission ?? t.missionItems;
  const sig = missionSignature(mission);
  const takeoffAt = flight?.takeoffAt ?? null;
  const packReady = !droneId || (!refs.loading && (!refs.data || applied !== null));
  const estKey = sig && packReady ? `${sig}#${energy.capacityMah ?? ''}#${energy.batteryType ?? ''}#${appliedKg ?? ''}#${takeoffAt ?? 'sol'}` : '';
  useEffect(() => {
    if (!estKey || !mission?.length) return;
    if ('key' in estimate && estimate.key === estKey) return;
    if (estimate.status === 'calcul') return;
    const atTakeoff = takeoffAt !== null;
    const when = atTakeoff ? takeoffAt! : (wallNow ?? Date.now());
    const req = {
      mission,
      takeoffAt: mode === 'rejeu' ? todayAt(when) : when,
      departureV: (atTakeoff ? flight?.voltageStart : t.mainV) ?? null,
      batteryType: energy.batteryType,
      capacityMah: energy.capacityMah,
      payloadKg: appliedKg != null && Number.isFinite(appliedKg) ? appliedKg : null,
    };
    engine.current ??= new WindpathEngine();
    setEstimate({ status: 'calcul', key: estKey });
    engine.current.estimate(req)
      .then((est) => setEstimate({ status: 'ok', key: estKey, est, atTakeoff }))
      .catch((e) => setEstimate({ status: 'erreur', key: estKey, message: e instanceof Error ? e.message : String(e) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [estKey, estimate.status]);

  // Recalcul au décollage (ou au redémarrage) impossible, en général faute d'internet (vent Open-Meteo) :
  // on garde la dernière estimation réussie pour la même mission, le même pack et le même colis.
  // Sans elle, plus de courbe prévue ni d'alerte d'écart, de marge ou de tension en plein vol.
  const kept = useRef<KeptEstimate | null>(null);
  if (kept.current === null && mode === 'direct') kept.current = readKeptEstimate();
  useEffect(() => {
    if (estimate.status !== 'ok' || mode !== 'direct') return;
    kept.current = { base: estBase(estimate.key), est: estimate.est, atTakeoff: estimate.atTakeoff };
    try { localStorage.setItem(EST_STORE, JSON.stringify(kept.current)); } catch { /* stockage plein */ }
  }, [estimate, mode]);
  const fallbackEst = estimate.status !== 'ok' && estKey && kept.current?.base === estBase(estKey) ? kept.current : null;
  const est = estimate.status === 'ok' ? estimate.est : fallbackEst?.est ?? null;
  const cmp: Comparison | null = useMemo(() => {
    if (!est) return null;
    const e = engine.current;
    return compareFlight(est, flight, { wp: t.wp, pos: t.pos, now: wallNow }, {
      voltageAt: e ? (m, a) => e.voltageAt(m, a) : undefined,
      landingMinVoltage: e ? (m) => e.landingMinVoltage(m) : undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [est, flight?.series.length, flight?.disarmedAt, t.wp]);

  // ---- état général ----
  const phase: PhaseId = live ? t.phase : flight?.disarmedAt ? 'pose' : 'sol';
  // fin non observée (télémétrie perdue, drone retrouvé désarmé ou redémarré) : vol terminé, bilan à compléter
  const endUnknown = !live && !!flight && !flight.disarmedAt && flight.lostAt != null;
  const landed = (!!flight?.disarmedAt || endUnknown) && !live;
  const flying = !!live && flight?.takeoffAt != null && !flight.disarmedAt;
  const hasTelemetry = t.sysid !== null;
  /** horloge des paquets : l'heure du PC en direct, l'heure simulée en rejeu (perte de liaison simulée à l'entraînement) */
  const clockNow = mode === 'rejeu' ? r?.simTime ?? null : Date.now();
  const linkAge = clockNow != null && t.lastPacketAt != null ? (clockNow - t.lastPacketAt) / 1000 : null;
  const linkLost = linkAge != null && linkAge > LINK_LOST_S;
  const level: CkLevel | null = cmp ? cmp.level : null;
  const stepState = (id: PhaseId | 'largage') => {
    if (!flight) return id === 'sol' ? 'current' : 'todo';
    if (id === 'largage') return flight.dropAt !== null ? 'done' : 'todo';
    const order: PhaseId[] = ['sol', 'decollage', 'croisiere', 'retour', 'atterrissage', 'pose'];
    const cur = order.indexOf(phase), me = order.indexOf(id);
    return me === cur ? 'current' : me < cur ? 'done' : 'todo';
  };
  const stepTime = (id: PhaseId | 'largage') => (flight
    ? ({ sol: flight.armedAt, decollage: flight.takeoffAt, croisiere: flight.transitionAt, largage: flight.dropAt, retour: flight.dropAt, atterrissage: flight.landingStartAt, pose: flight.disarmedAt } as Record<string, number | null>)[id]
    : null);
  const flightMs = flight?.takeoffAt ? ((landed ? flight.disarmedAt ?? flight.lostAt : wallNow) ?? flight.takeoffAt) - flight.takeoffAt : null;

  // ---- énergie ----
  const vt = est ? est.vtolUnmetered.takeoff + est.vtolUnmetered.landing : 0;
  const cap = est?.capacityMah ?? energy.capacityMah ?? null;
  const usedNow = flight?.takeoffAt ? (cmp?.realNow ?? flight.mah) + (flight.vtolSource ? flight.vtolMah : est?.vtolUnmetered.takeoff ?? 0) : null;
  const estTotal = est ? est.totalMah + vt : null;
  /** réserve de route prévue par WindPath (20 % du budget, énergie VTOL comprise) */
  const reserveMah = est ? (est.totalMah + vt) * est.reserveFraction : null;
  const reserveFrom = cap && est ? cap / (1 + est.reserveFraction) : null;
  const marginLevel: CkLevel | null = cmp?.marginPct == null ? null : cmp.marginPct < 0 ? 'danger' : cmp.marginPct < MARGIN_WARN_PCT ? 'warn' : 'ok';
  const vLevel: CkLevel | null = cmp?.projectedLandingMinV == null ? null : cmp.projectedLandingMinV < FAILSAFE_V ? 'danger' : cmp.projectedLandingMinV < FAILSAFE_V + LANDING_V_WARN_MARGIN ? 'warn' : 'ok';
  const estVNow = useMemo(() => {
    if (!cmp || !est) return null;
    const pts = est.points;
    const d = cmp.progressKm;
    for (let i = 1; i < pts.length; i++) {
      if (d <= pts[i].km) {
        const a = pts[i - 1], b = pts[i];
        if (a.v == null || b.v == null) return b.v ?? a.v;
        return b.km === a.km ? b.v : a.v + ((b.v - a.v) * (d - a.km)) / (b.km - a.km);
      }
    }
    return pts[pts.length - 1]?.v ?? null;
  }, [cmp, est]);

  // ---- tronçon en cours : courant et vent de face prévus par WindPath, comparés au réel ----
  const leg = useMemo(() => {
    const i = cmp?.currentRow;
    if (!est || i == null || i <= 0 || !est.points[i]) return null;
    const a = est.points[i - 1], b = est.points[i];
    const hours = (b.eta - a.eta) / 3.6e6;
    return {
      /** courant de la batterie principale attendu sur le tronçon (mAh du tronçon / durée en h = mA → A) */
      currentA: hours > 0 ? (b.cumMah - a.cumMah) / hours / 1000 : null,
      headwindMs: b.airSpeedMs != null && b.groundSpeedMs != null ? b.airSpeedMs - b.groundSpeedMs : null,
    };
  }, [est, cmp?.currentRow]);
  /** moyennes sur les 30 dernières secondes (les valeurs instantanées varient trop pour être comparées) */
  const avg30 = useMemo(() => {
    const s = flight?.series;
    if (!live || !s?.length) return { a: null, headwind: null };
    const from = s[s.length - 1].t - 30000;
    const recent = s.filter((x) => x.t >= from);
    const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    return {
      a: mean(recent.filter((x) => x.a != null).map((x) => x.a!)),
      headwind: mean(recent.filter((x) => x.airspeed != null && x.groundspeed != null).map((x) => x.airspeed! - x.groundspeed!)),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flight?.series.length, live]);
  // comparaison en croisière stabilisée seulement : la montée qui suit la transition gonfle le courant
  const cruising = (phase === 'croisiere' || phase === 'retour') && flight?.transitionAt != null && wallNow != null && wallNow - flight.transitionAt > 60000;
  const estA = cruising ? leg?.currentA ?? null : null;
  const aDevPct = estA && avg30.a != null ? ((avg30.a - estA) / estA) * 100 : null;
  /** indicatif : le courant suit le vent et les virages, seul l'écart d'énergie déclenche les alertes ; ambre au-delà de ±20 % */
  const aWarn = aDevPct != null && Math.abs(aDevPct) > DEVIATION_DANGER_PCT;
  const vtolNow = t.vtolA.length ? t.vtolA.reduce((a, b) => a + (b ?? 0), 0) : null;
  const headwind = cruising ? avg30.headwind : null;

  // ---- points de la mission ----
  const next = cmp && cmp.currentRow != null ? cmp.rows[cmp.currentRow] : null;
  const projAt = (rel: number) => (flight?.takeoffAt != null ? flight.takeoffAt + rel + (cmp?.delayS ?? 0) * 1000 : null);
  const dropRow = cmp?.rows.find((x) => x.drop) ?? null;
  const dropTime = flight?.dropAt ?? (dropRow ? projAt(dropRow.estRel) : null);

  const lastEvents = events.current.slice(-4).reverse();
  const estWhen = (atTakeoff: boolean, e: WindpathEstimate) => (atTakeoff ? 'recalculé au décollage' : `calculé au sol à ${hm(e.computedAt)}`);
  const estLine = fallbackEst && estimate.status === 'erreur'
    ? `Recalcul WindPath impossible (internet ?) : estimation ${estWhen(fallbackEst.atTakeoff, fallbackEst.est)} conservée`
    : est
    ? `WindPath ${estimate.status === 'ok' ? estWhen(estimate.atTakeoff, est) : fallbackEst ? `${estWhen(fallbackEst.atTakeoff, est)} (recalcul en cours)` : 'calculé au sol'} · ${num(est.totalKm, 1)} km · pack ${est.batteryType} Ah${cap ? ` ${num(cap)} mAh` : ''} · colis ${num(est.payloadKg, 1)} kg${mode === 'rejeu' ? ' · vent du jour (rejeu)' : ''}`
    : estimate.status === 'calcul' ? 'Calcul WindPath en cours (vent Open-Meteo)…'
      : estimate.status === 'erreur' ? `Estimation impossible : ${estimate.message}`
        : mission ? 'Mission lue' : 'En attente de la mission';
  const otherError = error ?? drones.error ?? refs.error;

  // ---- trafic : autres vols du drone port autour de notre drone (position GPS réelle) ----
  const liveFlights = useLiveFlights(drone?.drone_port_id ?? portFilter);
  // positions reçues des autres portables par le réseau local (sans internet), fusionnées avec celles du serveur
  const lan = useLanTraffic(drone?.drone_port_id ?? (portFilter || null));
  const own: OwnState | null = t.pos ? {
    lat: t.pos.lat, lon: t.pos.lon, alt: t.relAlt,
    track: flying ? t.heading : null, speed: flying ? t.groundspeed : null,
  } : null;
  // ni notre propre ligne, ni le même drone suivi depuis la Planification (copilote)
  const others = mergeTraffic(Object.values(liveFlights), lan.flights).filter((f) => f.user_id !== session.user.id && (!droneId || f.drone_id !== droneId)
    && Date.now() - Date.parse(f.updated_at) < STALE_MS);
  const traffic = trafficItems(others, own);
  const trafficLevel = worstTraffic(traffic);

  // ---- vent : mesuré par le drone (moyenne 30 s en croisière) comparé à la prévision WindPath du tronçon ----
  const windNow: WindNow = useMemo(() => {
    const pts = est?.points ?? [];
    const i = cmp?.currentRow != null && cmp.currentRow > 0 ? cmp.currentRow : pts.length > 1 ? 1 : null;
    const a = i != null ? pts[i - 1] : null, b = i != null ? pts[i] : null;
    const track = a && b ? (() => { const q = toLocalKm(a.lat, a.lon, b.lat, b.lon); return (Math.atan2(q.x, q.y) * 180 / Math.PI + 360) % 360; })() : null;
    const s = flight?.series;
    const measured = cruising && s?.length ? measuredWind(s, s[s.length - 1].t - 30000, s[s.length - 1].t) : null;
    const forecast = b ? { ms: b.windMs, dir: b.windDir, gust: b.gust } : null;
    return {
      measured, forecast, track,
      measuredNote: cruising ? 'pas de mesure de vent dans le flux' : flying ? 'mesure utilisée 1 min après la transition (croisière)' : 'mesuré en vol, en croisière',
      check: windCheck(measured?.ms ?? null, forecast?.ms ?? null),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [est, cmp?.currentRow, cruising, flight?.series.length]);
  // ---- point de non-retour : croisière aller, demi-tour direct vers le home avec le vent et le courant mesurés ----
  const home = homeOf(flight, mission ?? null);
  const pnr = useMemo(() => (flying && !linkLost && est && cmp && flight && home && t.pos
    ? noReturn({ est, cmp, flight, home, pos: t.pos, wind: windNow.measured ? { ms: windNow.measured.ms, dir: windNow.measured.dir } : null })
    : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flying, linkLost, est, cmp, flight?.series.length, home?.lat, home?.lon, windNow.measured?.ms]);
  const twLevel: CkLevel | null = [trafficLevel, windNow.check?.level ?? null].includes('danger') ? 'danger'
    : [trafficLevel, windNow.check?.level ?? null].includes('warn') ? 'warn' : null;

  // ---- annonces vocales des alertes (une fois à l'apparition, à l'aggravation, rappel des alertes rouges toutes les 3 min) ----
  const voice = useVoiceSettings();
  const piperVoices = usePiperVoices();
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => { onSpeaking(setSpeaking); return () => { onSpeaking(null); stopSpeaking(); }; }, []);
  const spokenAlerts: { kind: string; level: 'warn' | 'danger'; text: string }[] = [];
  if (flying && cmp) {
    const fr1 = (v: number) => num(v, 1);
    for (const x of cmp.reasons) {
      if (x.level === 'ok') continue;
      const lvl = x.level;
      const head = lvl === 'danger' ? 'Alerte' : 'Attention';
      if (/^consommation/i.test(x.text) && cmp.deviationPct != null) {
        spokenAlerts.push({ kind: 'conso', level: lvl, text: `${head} : consommation ${Math.round(cmp.deviationPct)} pour cent au-dessus de l'estimation.` });
      } else if (/réserve|marge/i.test(x.text)) {
        spokenAlerts.push({ kind: 'marge', level: lvl, text: lvl === 'danger'
          ? `${head} : la réserve de ${Math.round((est?.reserveFraction ?? 0.2) * 100)} pour cent sera entamée à l'atterrissage.`
          : `${head} : marge projetée faible, ${Math.round(cmp.marginPct ?? 0)} pour cent après réserve.` });
      } else if (/tension/i.test(x.text) && cmp.projectedLandingMinV != null) {
        spokenAlerts.push({ kind: 'tension', level: lvl, text: lvl === 'danger'
          // arrondi vers le bas : « 38,0 volts, sous le seuil de 38 volts » serait contradictoire pour 37,96 V
          ? `${head} : tension mini d'atterrissage projetée ${fr1(Math.floor(cmp.projectedLandingMinV * 10) / 10)} volts, sous le seuil de sécurité de ${FAILSAFE_V} volts. Remise des gaz probable.`
          : `${head} : tension mini d'atterrissage projetée ${fr1(cmp.projectedLandingMinV)} volts, proche du seuil de sécurité de ${FAILSAFE_V} volts.` });
      }
    }
  }
  if (flying && pnr?.alert && pnr.level !== 'ok') {
    const head = pnr.level === 'danger' ? 'Alerte' : 'Attention';
    const min = pnr.pnrInS != null ? Math.max(1, Math.round(pnr.pnrInS / 60)) : null;
    spokenAlerts.push({ kind: 'pnr', level: pnr.level, text: pnr.passed
      ? `${head} : point de non-retour dépassé. Demi-tour maintenant : marge ${Math.round(pnr.now.marginPct)} pour cent après réserve.`
      : `${head} : point de non-retour dans ${min} minute${min !== 1 ? 's' : ''}. Décider maintenant de continuer ou de faire demi-tour.` });
  }
  if (live && linkLost) spokenAlerts.push({ kind: 'liaison', level: 'danger', text: 'Alerte : liaison télémétrie perdue.' });
  // trafic : annoncé dès que notre drone est armé (un autre drone peut arriver au drone port avant le décollage)
  if (t.armed || flying) {
    for (const x of traffic) {
      if (x.level === 'warn' || x.level === 'danger') spokenAlerts.push({ kind: `trafic:${x.f.drone_id}`, level: x.level, text: trafficSpeech(x) });
    }
  }
  if (flying && (windNow.check?.level === 'warn' || windNow.check?.level === 'danger')) {
    spokenAlerts.push({ kind: 'vent', level: windNow.check.level, text: `${windNow.check.level === 'danger' ? 'Alerte' : 'Attention'} : ${windNow.check.text.replace(/m\/s/g, 'mètres par seconde')}.` });
  }
  // santé du drone : annoncée en vol (armé), hors phase au sol
  const healthAlerts = t.armed ? health.current.alerts : [];
  for (const a of healthAlerts) spokenAlerts.push({ kind: `sante:${a.kind}`, level: a.level, text: a.speech });
  const healthLevel: CkLevel | null = healthAlerts.some((a) => a.level === 'danger') ? 'danger' : healthAlerts.length ? 'warn' : null;
  const alertSig = spokenAlerts.map((a) => `${a.kind}:${a.level}`).join('|');
  useEffect(() => {
    const now = Date.now();
    const m = announced.current;
    const seen = new Set<string>();
    for (const a of spokenAlerts) {
      seen.add(a.kind);
      const prev = m.get(a.kind);
      // une alerte qui disparaît moins d'une minute puis revient n'est pas réannoncée (valeur qui oscille autour du seuil)
      const fresh = !prev || (prev.clearedAt != null && now - prev.clearedAt > 60000);
      // aggravation annoncée, sauf si l'alerte rouge a déjà été dite il y a moins de 3 min (valeur qui oscille entre ambre et rouge)
      const worse = prev && prev.level === 'warn' && a.level === 'danger' && (prev.dangerAt == null || now - prev.dangerAt > 180000);
      const remind = prev && prev.clearedAt == null && a.level === 'danger' && now - prev.at > 180000;
      if (fresh || worse || remind) {
        speak(a.text, a.level === 'danger');
        if (mode === 'direct') gcsLog(a.level === 'danger' ? 'error' : 'warn', `Alerte annoncée : ${a.text}`);
        m.set(a.kind, { level: a.level, at: now, clearedAt: null, dangerAt: a.level === 'danger' ? now : prev?.dangerAt ?? null });
        if (a.kind !== 'liaison') allClear.current = { pending: true, since: null };
      } else if (prev) {
        prev.clearedAt = null;
        prev.level = a.level;
      }
    }
    for (const [k, v] of m) {
      if (seen.has(k) || v.clearedAt != null) continue;
      v.clearedAt = now;
      if (k === 'liaison') speak('Liaison rétablie.');
    }
    // retour à la normale annoncé après 30 s sans aucune alerte
    const ac = allClear.current;
    const calm = !spokenAlerts.some((a) => a.kind !== 'liaison');
    if (ac.pending && calm && flying) {
      ac.since ??= now;
      if (now - ac.since > 30000) { speak('Situation revenue à la normale.'); allClear.current = { pending: false, since: null }; }
    } else ac.since = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [alertSig, Math.floor(Date.now() / 5000)]);
  /** écart réel − prévu au même point, et à l'arrivée (projection, ou réel une fois posé) */
  const devMah = cmp?.realNow != null && cmp.estNow != null && cmp.deviationPct != null ? cmp.realNow - cmp.estNow : null;
  const endDevMah = cmp?.projectedMah != null && est && flight?.takeoffAt ? cmp.projectedMah - est.totalMah : null;
  // perte de liaison en vol : chiffres figés à la dernière donnée (grisés) + estimation d'après le plan
  const frozenNow = flying && linkLost && t.lastPacketAt != null;
  const lossEst = frozenNow && est && cmp && flight?.takeoffAt != null
    ? estimateDuringLoss(est, cmp, t.lastPacketAt!, flight.takeoffAt, clockNow ?? Date.now()) : null;
  const frozenLabel = frozenNow ? `figé depuis ${chrono((clockNow ?? Date.now()) - t.lastPacketAt!)}` : null;

  // ---- contrôle avant vol (au sol, carte Préparation) ----
  const appliedPack = refs.data && applied?.packId ? refs.data.packs.find((p) => p.id === applied.packId) ?? null : null;
  const checks = preflightChecks({
    missionPoints: mission?.length ?? null, missionStale: t.missionStale,
    drone, boardKnown, pack: appliedPack, restingV: t.mainV, armed: t.armed,
    est, estimating: estimate.status === 'calcul', failsafeV: FAILSAFE_V, landingWarnMarginV: LANDING_V_WARN_MARGIN,
  });
  const checkLevel = checksLevel(checks);

  // ---- vent mesuré par le drone sur chaque tronçon parcouru (comparé à la prévision WindPath) ----
  const winds = useMemo(() => (est ? legWinds(est, flight) : new Map<number, { ms: number; dir: number | null }>()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [est, flight?.passes.length, flight?.disarmedAt]);

  // ---- météo au drone port et à la destination (CSB choisi, sinon point de largage) ----
  const sites: Site[] = useMemo(() => {
    const out: Site[] = [];
    const port = ports.find((p) => p.id === (drone?.drone_port_id ?? portFilter));
    if (port?.latitude != null && port.longitude != null) out.push({ key: 'depart', label: 'Drone port', name: port.name, lat: Number(port.latitude), lon: Number(port.longitude) });
    const fac = applied?.destinationId ? refs.data?.facilities.find((f) => f.id === applied.destinationId) : null;
    const dropPt = est?.points.find((p) => p.drop) ?? null;
    if (fac?.latitude != null && fac.longitude != null) out.push({ key: 'destination', label: 'Destination', name: fac.name, lat: Number(fac.latitude), lon: Number(fac.longitude) });
    else if (dropPt) out.push({ key: 'destination', label: 'Destination', name: `Point de largage (WP ${dropPt.seq})`, lat: dropPt.lat, lon: dropPt.lon });
    return out;
  }, [ports, drone?.drone_port_id, portFilter, applied?.destinationId, refs.data, est]);

  // ---- vols en attente d'envoi (hors ligne) ----
  const queue = useSaveQueue();
  // rappel de la vérification des vols du poste (faite dans sa propre fenêtre, jamais dans le cockpit)
  const [checkResult, setCheckResult] = useState(() => lastResult());
  useEffect(() => {
    const sync = () => setCheckResult(lastResult());
    window.addEventListener('storage', sync);
    window.addEventListener(CHECK_EVENT, sync);
    return () => { window.removeEventListener('storage', sync); window.removeEventListener(CHECK_EVENT, sync); };
  }, []);

  // ---- mise à jour de l'application Windows ----
  const [update, setUpdate] = useState<GcsUpdate | null>(null);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!bridge?.latestVersion) return;
    void bridge.latestVersion().then(setLatestVersion).catch(() => undefined);
    return bridge.onLatest?.(setLatestVersion);
  }, [bridge]);
  const newerAvailable = !!(appVersion && latestVersion && versionNewer(latestVersion, appVersion));
  useEffect(() => {
    if (!bridge) return;
    void bridge.getConfig().then((c) => setAppVersion(c.version));
    void bridge.updateState?.().then(setUpdate);
    return bridge.onUpdate?.(setUpdate);
  }, [bridge]);

  // ---- position GPS partagée avec le drone port (application GCS, en direct, hors mode essai) ----
  // La position est partagée dès que le drone envoie sa télémétrie, même si la mission n'a pas été lue
  // (plan écrit sans « Read » dans Mission Planner, application lancée après l'envoi) : sans elle, les autres
  // portables ne voyaient pas ce drone sur leur radar. Route et point de largage seulement si la mission est connue.
  const gpsLive: GpsLive | null = useMemo(() => {
    if (!hasTelemetry || (!mission?.length && !t.pos)) return null;
    const wps = (mission ?? []).filter((m) => m.lat || m.lon);
    const route = est
      ? est.points.map((p) => [p.lat, p.lon, p.alt] as [number, number, number | null])
      : wps.map((m) => [m.lat, m.lon, m.alt] as [number, number, number | null]);
    const dropSeq = est ? est.points.findIndex((p) => p.drop) : (() => {
      const d = mission?.length ? findDropPoint(mission) : null;
      return d ? wps.findIndex((m) => m.seq === d.seq) : -1;
    })();
    const iso = (x: number | null | undefined) => (x == null ? null : new Date(x).toISOString());
    return {
      status: landed ? 'arrive' : flight?.takeoffAt ? 'vol' : 'sol',
      lat: t.pos?.lat ?? null, lon: t.pos?.lon ?? null,
      altitude_m: t.relAlt != null ? Math.round(t.relAlt) : null,
      heading_deg: t.heading != null ? Math.round(t.heading) % 360 : null,
      ground_speed_ms: t.groundspeed != null ? Math.min(199, Math.max(0, Math.round(t.groundspeed * 10) / 10)) : null,
      phase: PHASE_LABELS[phase],
      next_label: next ? `WP ${next.seq}` : null,
      next_eta: next ? iso(projAt(next.estRel)) : null,
      delay_s: cmp?.delayS != null ? Math.round(cmp.delayS) : null,
      takeoff_at: iso(flight?.takeoffAt),
      landing_eta: iso(cmp?.projectedLandingAt),
      drop_eta: iso(dropTime),
      mission_name: mission?.length ? 'Mission lue dans le drone (application GCS)' : 'Mission non lue (application GCS)',
      route: route.length ? route.slice(0, 500) : null,
      drop_index: dropSeq >= 0 ? dropSeq : null,
      battery_pct: cmp?.remainingPct != null ? Math.round(Math.max(-50, Math.min(150, cmp.remainingPct))) : null,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasTelemetry, mission, est, landed, flight?.takeoffAt, t.pos?.lat, t.pos?.lon, t.relAlt, phase, next?.seq, cmp?.delayS, cmp?.projectedLandingAt, dropTime]);
  const gps = useGpsShare({ enabled: mode === 'direct' && !testMode, userId: session.user.id, droneId, dronePortId: drone?.drone_port_id ?? null, live: gpsLive, stale: linkLost });
  // même position diffusée aux autres portables du réseau local (chaque seconde, hors liaison perdue et mode essai)
  useLanBroadcast({ enabled: mode === 'direct' && !testMode && !linkLost, live: gpsLive, droneId, droneCode: drone?.code ?? null,
    portId: drone?.drone_port_id ?? null, dataAt: t.lastPacketAt });

  // ---- données hors ligne (copies locales du poste) : signalées, et rechargées au retour du réseau ----
  const offlineSince = useOfflineSince();
  useEffect(() => {
    const on = () => { void drones.reload(); void refs.reload(); void healthHistory.reload(); };
    window.addEventListener('online', on);
    return () => window.removeEventListener('online', on);
  }, [drones.reload, refs.reload, healthHistory.reload]);

  // ---- vol en cours gardé sur ce poste (toutes les 5 s) : repris après un redémarrage de l'application en vol ----
  useEffect(() => {
    if (mode !== 'direct') return;
    const snap = t.snapshot();
    try {
      if (snap) localStorage.setItem(FLIGHT_SNAPSHOT, JSON.stringify(snap));
      else if (!live && t.armed === false) localStorage.removeItem(FLIGHT_SNAPSHOT);
    } catch { /* stockage plein */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, Math.floor(Date.now() / 5000)]);

  // ---- anti-veille : écran et portable restent allumés tant que la télémétrie arrive ou qu'un vol est en cours ----
  const telemetryRecent = t.lastPacketAt != null && Date.now() - t.lastPacketAt < 120_000;
  const keepAwake = mode === 'direct' && (!!live || telemetryRecent);
  useEffect(() => {
    if (!bridge?.keepAwake) return;
    void bridge.keepAwake(keepAwake).catch(() => undefined);
  }, [bridge, keepAwake]);
  useEffect(() => () => { void bridge?.keepAwake?.(false).catch(() => undefined); }, [bridge]);

  // ---- journal local : liaison, drone, estimation, partage, mode essai (suivi en direct seulement) ----
  const lossStart = useRef<number | null>(null);
  useEffect(() => {
    if (mode !== 'direct') return;
    if (linkLost && live) {
      lossStart.current = t.lastPacketAt ?? Date.now();
      const p = t.pos;
      gcsLog('error', `Liaison télémétrie perdue en ${flying ? 'vol' : 'phase ' + PHASE_LABELS[phase]} (${drone?.code ?? 'drone ?'}) · dernière position ${p ? `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}` : 'inconnue'}`
        + ` à ${hms(t.lastPacketAt)}, alt ${t.relAlt != null ? Math.round(t.relAlt) : '?'} m, cap ${t.heading != null ? Math.round(t.heading) : '?'}°, ${t.groundspeed != null ? num(t.groundspeed, 0) : '?'} m/s, conso ${flight?.mah ?? '?'} mAh`);
    } else if (!linkLost && lossStart.current !== null) {
      gcsLog('info', `Liaison télémétrie rétablie après ${Math.round((Date.now() - lossStart.current) / 1000)} s`);
      lossStart.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkLost]);
  useEffect(() => { if (mode === 'direct' && drone) gcsLog('info', `Drone associé : ${drone.code} (sysid ${t.sysid ?? '?'}, carte ${t.boardUid ?? 'non lue'})`); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [drone?.id]);
  useEffect(() => { if (mode === 'direct' && hasTelemetry) gcsLog(testMode ? 'warn' : 'info', testMode ? 'Mode essai : rien ne sera enregistré ni partagé' : 'Mode réel'); },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [testMode]);
  useEffect(() => { if (mode === 'direct' && gps.error) gcsLog('warn', gps.error); }, [gps.error, mode]);
  useEffect(() => {
    if (mode !== 'direct') return;
    if (estimate.status === 'ok') gcsLog('info', `Estimation WindPath ${estimate.atTakeoff ? 'recalculée au décollage' : 'calculée au sol'} : ${num(estimate.est.totalMah)} mAh, ${num(estimate.est.totalKm, 1)} km`);
    else if (estimate.status === 'erreur') gcsLog('warn', `Estimation WindPath impossible : ${estimate.message}${fallbackEst ? ' (estimation précédente conservée)' : ''}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [estimate.status]);
  // ---- onglet Instruments : état lu à chaque image par les instruments analogiques ----
  const analogInfo = useRef<AnalogInfo | null>(null);
  analogInfo.current = {
    mode: t.mode,
    phase,
    armed: t.armed,
    // vol stationnaire (modes Q*) ou décollage / atterrissage VTOL d'une mission
    vtol: !!t.mode?.startsWith('Q') || (!!live && (phase === 'decollage' || phase === 'atterrissage')),
    mission: mission ?? null,
    wp: t.wp,
    takeoffAt: flight?.takeoffAt ?? null,
    landedAt: landed ? flight?.disarmedAt ?? null : null,
    lowVolt: FAILSAFE_V,
    home: homeOf(flight, mission ?? null),
  };
  const analogSrc = useMemo<AnalogSource>(() => ({
    feed: () => feed.current,
    info: () => analogInfo.current!,
    // horloge des paquets : celle du PC en direct, l'heure simulée en rejeu
    clock: () => (mode === 'rejeu' ? replay.current?.simTime ?? Date.now() : Date.now()),
    speed: () => (mode === 'rejeu' && replay.current?.playing ? replay.current.speed : 1),
  }), [mode]);
  const strip = (
    <>
      <span className={`ck-strip-state is-${level ?? 'off'}`}>{!cmp ? (hasTelemetry ? 'STANDBY' : 'SANS TÉLÉMÉTRIE') : level === 'ok' ? 'NOMINAL' : level === 'warn' ? 'ATTENTION' : 'ALERTE'}</span>
      <span>{PHASE_LABELS[phase]}</span>
      {next && <span>WP {next.seq} · {num(Math.max(0, next.km - (cmp?.progressKm ?? 0)), 1)} km{flight?.takeoffAt ? ` · ≈ ${hm(projAt(next.estRel))}` : ''}</span>}
      {flight?.takeoffAt && cmp?.projectedLandingAt && <span>atterrissage {hm(cmp.projectedLandingAt)}</span>}
      {cmp?.marginPct != null && <span style={{ color: levelColor(marginLevel) }}>marge {num(cmp.marginPct, 1)} %</span>}
      {cmp?.deviationPct != null && <span style={{ color: levelColor(devLevel(cmp.deviationPct)) }}>écart {signed(cmp.deviationPct)} %</span>}
      {t.mainV != null && <span>{num(t.mainV, 1)} V</span>}
    </>
  );
  const openFlight = (id: string, crm: boolean) => { window.open(`#/vols/${id}${crm ? '/crm' : ''}`, '_blank'); };
  // changement de pilote (application GCS) : jamais drone armé ; un vol posé non enregistré est signalé avant
  const switchBlocked = t.armed || flying ? "Disponible après l'atterrissage" : null;
  const switchWarn = !testMode && drone && lastFlight && !live && !lastSaved && skippedFlight !== lastKey
    ? "Le vol posé n'est pas encore enregistré. Enregistrez-le d'abord avec le compte actuel : il serait sinon enregistré par le pilote suivant."
    : null;

  return (
    <div className={`ck${level ? ` ck-${level}` : ''}${linkLost ? ' ck-linklost' : ''}`}>

      {/* ================= barre d'annonces ================= */}
      <header className="ck-top">
        <div className="ck-id">
          <span className="ck-id-code">{drone?.code ?? (hasTelemetry ? `SYSID ${t.sysid}` : 'UAV')}</span>
          {hasTelemetry && (
            <select className="ck-select" value={droneId} onChange={(e) => setDrone(e.target.value)} aria-label="Drone associé à cet appareil">
              <option value="">drone ?</option>
              {drones.data?.map((d) => <option key={d.id} value={d.id}>{d.code}</option>)}
            </select>
          )}
          {refs.data && prep && (
            <button type="button" className={`ck-prep-chip${validated ? ' is-ok' : ' is-todo'}`} onClick={() => setShowPrep(true)}
              title={prepSummary(refs.data, applied ?? prep)}>
              {validated ? '✓ ' : '▲ '}{validated ? 'Préparation' : 'Préparation à valider'}
            </button>
          )}
          <div className="ck-tabs" role="tablist" aria-label="Affichage du cockpit">
            <button type="button" role="tab" aria-selected={tab === 'vol'} className={tab === 'vol' ? 'is-active' : ''} onClick={() => setTab('vol')}>
              Vol{tab !== 'vol' && (level === 'warn' || level === 'danger') && <i className={`ck-tab-badge is-${level}`} aria-label={level === 'danger' ? 'alerte' : 'attention'} />}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'tw'} className={tab === 'tw' ? 'is-active' : ''} onClick={() => setTab('tw')}>
              Trafic & météo{tab !== 'tw' && twLevel && <i className={`ck-tab-badge is-${twLevel}`} aria-label={twLevel === 'danger' ? 'alerte' : 'attention'} />}
            </button>
            <button type="button" role="tab" aria-selected={tab === 'inst'} className={tab === 'inst' ? 'is-active' : ''} onClick={() => setTab('inst')}>
              Instruments
            </button>
            <button type="button" role="tab" aria-selected={tab === 'sante'} className={tab === 'sante' ? 'is-active' : ''} onClick={() => setTab('sante')}>
              Santé{tab !== 'sante' && healthLevel && <i className={`ck-tab-badge is-${healthLevel}`} aria-label={healthLevel === 'danger' ? 'alerte' : 'attention'} />}
            </button>
          </div>
        </div>
        <div className="ck-annun">
          {training && <span className="ck-ann is-training" title="Rejeu avec pannes simulées : rien n'est enregistré ni partagé">ENTRAÎNEMENT · PANNES SIMULÉES</span>}
          {testMode && !training && <span className="ck-ann is-test" title={autoTest ? (t.simulated ? 'Simulateur détecté (SITL)' : 'Carte de vol inconnue : simulateur probable') : 'Mode essai choisi'}>ESSAI · RIEN N'EST ENREGISTRÉ</span>}
          <span className={`ck-ann${t.armed ? ' is-on' : ''}`}>{t.armed === null ? 'NO DATA' : t.armed ? 'ARMÉ' : 'DÉSARMÉ'}</span>
          <span className="ck-ann is-mode">{t.mode ?? '—'}</span>
          <span className={`ck-ann${linkLost ? ' is-danger' : hasTelemetry ? ' is-ok' : ''}`}>
            {mode === 'rejeu' ? `REJEU${r ? (r.speed === Infinity ? ' MAX' : ` ×${r.speed}`) : ''}${linkLost ? ` · LIAISON ${Math.round(linkAge!)} s` : ''}` : linkLost ? `LIAISON ${Math.round(linkAge!)} s` : hasTelemetry ? 'LIAISON' : 'ATTENTE'}
          </span>
        </div>
        <ol className="ck-phases">
          {STEPS.map((s) => (
            <li key={s.id} className={`is-${stepState(s.id)}`}>
              <span className="ck-phase-name">{s.label}</span>
              <span className="ck-phase-time">{hm(stepTime(s.id))}</span>
            </li>
          ))}
        </ol>
        <div className="ck-clock">
          <span className="ck-clock-main">{hms(wallNow)}</span>
          <span className="ck-clock-sub">VOL {chrono(flightMs)}</span>
        </div>
        <div className={`ck-master is-${level ?? 'off'}`} role="status">
          <span>{!cmp ? (estimate.status === 'calcul' ? 'CALCUL' : 'STANDBY') : level === 'ok' ? 'NOMINAL' : level === 'warn' ? 'ATTENTION' : 'ALERTE'}</span>
        </div>
      </header>

      {/* ================= tableau de bord ================= */}
      {tab === 'tw' ? (
        <TrafficWeather
          strip={<>{strip}<button type="button" className="ck-btn" onClick={() => setTab('vol')}>Vue de vol</button></>}
          own={own}
          ownRoute={(est?.points ?? mission?.filter((m) => m.lat || m.lon) ?? []).map((p) => ({ lat: p.lat, lon: p.lon }))}
          drop={(() => { const d = est?.points.find((p) => p.drop); return d ? { lat: d.lat, lon: d.lon } : null; })()}
          items={traffic}
          sites={sites}
          wind={windNow}
          est={est}
          currentRow={cmp?.currentRow ?? null}
          winds={winds}
          timeAt={(rel) => (flight?.takeoffAt ? projAt(rel) : null)}
          lan={{ available: lan.available, peers: lan.peers }}
        />
      ) : tab === 'inst' && hasTelemetry ? (
        <AnalogPanel src={analogSrc} linkLost={linkLost} testMode={testMode} health={healthAlerts}
          strip={<>{strip}<button type="button" className="ck-btn" onClick={() => setTab('vol')}>Vue de vol</button></>} />
      ) : tab === 'sante' && hasTelemetry ? (
        <HealthPanel hm={health.current} now={wallNow ?? Date.now()} time={hms} droneLabel={drone?.code ?? 'ce drone'}
          strip={<>{strip}<button type="button" className="ck-btn" onClick={() => setTab('vol')}>Vue de vol</button></>} />
      ) : !hasTelemetry ? (
        <div className="ck-wait">
          <div className="ck-radar"><span /></div>
          <div className="ck-wait-text">
            <strong>{mode === 'direct' ? 'EN ATTENTE DE TÉLÉMÉTRIE' : 'AUCUN TLOG CHARGÉ'}</strong>
            <span>{mode === 'direct' ? (status?.message ?? "Démarrage de l'écoute du flux MAVLink de Mission Planner…") : 'Rejouez un vol enregistré : choisissez un ou plusieurs fichiers .tlog (un vol coupé en deux fichiers se rejoue en les sélectionnant ensemble).'}</span>
            {mode === 'rejeu' && (
              <label className="ck-btn is-primary">Choisir des tlogs…<input type="file" accept=".tlog" multiple hidden onChange={(e) => { startReplay(e.target.files); e.target.value = ''; }} /></label>
            )}
            {!bridge && <span className="ck-dim">Le suivi en direct se fait depuis l'application Windows du laptop GCS.</span>}
          </div>
        </div>
      ) : (
        <main className="ck-grid">
          {/* ---- gauche : points de la mission, prévu / réel ---- */}
          <Panel title="Points de la mission" led={cmp ? devLevel(cmp.deviationPct) ?? 'info' : null} className="ck-wps" style={{ ['--i' as string]: 1 }}
            right={cmp ? `${cmp.rows.filter((x) => x.pass).length} / ${cmp.rows.length} passés` : undefined}>
            {cmp && est ? (
              <WaypointTable cmp={cmp} takeoffAt={flight?.takeoffAt ?? null}
                live={flying && cmp.realNow != null ? { km: cmp.progressKm, estMah: cmp.estNow, realMah: cmp.realNow, estV: estVNow, realV: t.mainV } : null} />
            ) : <div className="ck-empty">{estLine}</div>}
            <div className="ck-wps-foot">
              <span className="ck-dim" title={estLine}>{cmp ? estLine : 'mAh = batterie principale depuis l\'armement'}</span>
              {cmp && est && <button type="button" className="ck-btn is-accent" onClick={() => setShowTable(true)}>Détails</button>}
            </div>
          </Panel>

          {/* ---- centre : énergie + écart, puis courbes ---- */}
          <div className="ck-center">
            <div className="ck-hero">
              <Panel title="Énergie batterie" led={marginLevel} className={`ck-energy${frozenNow ? ' is-stale' : ''}`} style={{ ['--i' as string]: 2 }}
                right={frozenLabel ? <span className="ck-stale-tag">{frozenLabel}</span> : applied?.packId ? energy.label : undefined}>
                <EnergyRing capacity={cap} usedNow={usedNow} projected={cmp?.projectedTotalMah ?? null} estimated={estTotal}
                  reserveFrom={reserveFrom} remainingPct={cmp?.remainingPct ?? null} marginPct={cmp?.marginPct ?? null} level={marginLevel} landed={landed} />
                {/* au sol et au bilan : budget prévu par WindPath ; en vol : compteurs en direct */}
                {est && (!flight?.takeoffAt || landed) ? (
                  <BudgetBar capacity={cap} cruiseMah={est.totalMah} vtolMah={vt} reserveFraction={est.reserveFraction}
                    realMah={landed && !endUnknown ? usedNow : null} />
                ) : (
                <div className="ck-row3">
                  <Readout label="Compteur" value={t.mainMah} unit="mAh" size="sm" sub="depuis mise sous tension" />
                  <Readout label="Courant" value={t.mainA} unit="A" size="sm" sub={t.vtolA.length ? `VTOL ${num(t.vtolA.reduce((a, b) => a + (b ?? 0), 0))} A` : undefined} />
                  <Readout label="VTOL" value={flight?.vtolMah ?? null} unit="mAh" size="sm" sub={flight?.vtolSource === 'esc' ? 'mesuré ESC' : flight?.vtolSource ? 'mesuré' : 'calibré'} />
                </div>
                )}
              </Panel>
              <Panel title="Écart réel / estimation" led={devLevel(cmp?.deviationPct ?? null)} className={`ck-deviation${frozenNow ? ' is-stale' : ''}`} style={{ ['--i' as string]: 3 }}
                right={frozenLabel ? <span className="ck-stale-tag">{frozenLabel}</span> : cmp?.ratio != null ? `rapport croisière ${num(cmp.ratio, 2)}` : undefined}>
                <div className="ck-dev-main">
                  <Readout label="Au même point" value={devMah} text={devMah != null ? signed(devMah) : undefined} unit="mAh" size="lg" level={devLevel(cmp?.deviationPct ?? null)} />
                  <span className="ck-dev-pct" style={{ color: levelColor(devLevel(cmp?.deviationPct ?? null)) }}>{cmp?.deviationPct != null ? `${signed(cmp.deviationPct)} %` : '—'}</span>
                </div>
                <DeviationTape pct={cmp?.deviationPct ?? null} warn={DEVIATION_WARN_PCT} danger={DEVIATION_DANGER_PCT} />
                <div className="ck-dev-vals">
                  <span><i style={{ background: CK.real }} />réel <b>{cmp?.realNow != null ? num(cmp.realNow) : '—'}</b></span>
                  <span><i style={{ background: CK.est }} />prévu <b>{cmp?.estNow != null ? num(cmp.estNow) : '—'}</b></span>
                  <span className="ck-dev-end">arrivée{(!landed || endUnknown) && endDevMah != null ? ' (projeté)' : ''} <b>{endDevMah != null ? `${signed(endDevMah)} mAh` : '—'}</b></span>
                </div>
                {frozenNow && (
                  <div className="ck-dev-loss" role="status">
                    <b>Sans liaison · estimé d'après le plan, pas mesuré</b>
                    {lossEst ? (
                      <span>
                        {lossEst.landingDue ? 'atterrissage prévu dépassé' : <>≈ {num(lossEst.km, 1)} km{lossEst.nextName ? `, vers ${lossEst.nextName}` : ''}</>}
                        {' · '}conso ≈ <b>{num(lossEst.mah)}</b> mAh
                      </span>
                    ) : <span>chiffres ci-dessus : dernière donnée reçue</span>}
                  </div>
                )}
              </Panel>
            </div>
            <Panel title="Consommation le long de la mission" className="ck-chart-panel" style={{ ['--i' as string]: 4 }}
              right={<ChartLegend items={[{ label: 'Estimation', color: CK.est, dash: 'dashed' }, { label: 'Réel', color: CK.real }, { label: 'Projection', color: CK.real, dash: 'dotted' }]} />}>
              {cmp ? (
                <CockpitChart xMax={cmp.totalKm} now={flying ? cmp.progressKm : null} yMin={0} yFormat={(v) => `${num(v)} mAh`}
                  markers={[
                    ...(dropRow ? [{ x: dropRow.km, label: 'largage', color: CK.drop }] : []),
                    ...(pnr && pnr.pnrKm != null && !pnr.beyondTurn ? [{ x: pnr.pnrKm, label: 'non-retour', color: pnr.level === 'danger' ? CK.danger : CK.warn }] : []),
                  ]}
                  refLines={est ? [{ y: est.totalMah, label: `Total prévu ${num(est.totalMah)} mAh`, color: CK.est, badge: true }] : []}
                  bands={est && reserveMah ? [{ from: est.totalMah, to: est.totalMah + reserveMah, label: `Réserve prévue ${Math.round(est.reserveFraction * 100)} % · ${num(reserveMah)} mAh`, color: CK.warn }] : []}
                  series={[
                    { key: 'est', label: 'Estimation', color: CK.est, dash: 'dashed', points: cmp.curves.estMah },
                    { key: 'proj', label: 'Projection', color: CK.real, dash: 'dotted', points: cmp.curves.projMah },
                    { key: 'real', label: 'Réel', color: CK.real, points: cmp.curves.realMah, area: true },
                  ]} />
              ) : <div className="ck-empty">{estLine}</div>}
            </Panel>
            <Panel title="Tension le long de la mission" className="ck-chart-panel is-small" style={{ ['--i' as string]: 5 }}
              right={<ChartLegend items={[{ label: 'Estimation', color: CK.est, dash: 'dashed' }, { label: 'Réel', color: CK.real }]} />}>
              {cmp ? (
                <CockpitChart xMax={cmp.totalKm} now={flying ? cmp.progressKm : null} yFormat={(v) => `${num(v, 1)} V`}
                  markers={dropRow ? [{ x: dropRow.km, label: 'largage', color: CK.drop }] : []}
                  refLines={Math.min(...cmp.curves.realV.map((p) => p.y), ...cmp.curves.estV.map((p) => p.y)) < FAILSAFE_V + 4 ? [{ y: FAILSAFE_V, label: `failsafe ${FAILSAFE_V} V`, color: CK.danger }] : []}
                  series={[
                    { key: 'est', label: 'Estimation', color: CK.est, dash: 'dashed', points: cmp.curves.estV },
                    { key: 'real', label: 'Réel', color: CK.real, points: cmp.curves.realV },
                  ]} />
              ) : <div className="ck-empty">—</div>}
            </Panel>
          </div>

          {/* ---- droite : arrivée, tension, vol / bilan ---- */}
          {landed && flight ? (
            <Panel title="Bilan du vol" led={flightWarnings(flight).length ? 'warn' : 'ok'} className="ck-right ck-debrief-panel" style={{ ['--i' as string]: 6 }}>
              <Debrief f={flight} cmp={cmp} est={est} drone={drone} refs={refs.data} prep={applied} testMode={testMode}
                health={(() => {
                  const summary = health.current.summaryFor(flight.armedAt);
                  if (!summary) return null;
                  // référence sans ce vol (déjà enregistré : il est dans l'historique)
                  const key = tlogKey(flight);
                  const base = motorBaseline((healthHistory.data ?? []).filter((x) => x.key !== key).map((x) => x.summary));
                  return { summary, findings: healthFindings(summary, base) };
                })()}
                onEdit={() => setShowPrep(true)} onQrfCause={(c) => { if (applied) { setApplied({ ...applied, qrfCause: c }); setPrep((p) => (p ? { ...p, qrfCause: c } : p)); } }}
                onOpen={openFlight}
                myPilotId={myPilot?.id ?? null}
                onSwitchTo={gcsUi ? (target) => gcsUi.openSwitch({ target }) : undefined}
                droneNow={hasTelemetry && !linkLost ? { mah: t.mainMah, v: t.mainV } : null} />
              {newPlan && !lastSaved && (
                <div className="ck-next-plan">
                  <span>Nouveau plan lu pour le vol suivant. Enregistrez ce vol, ou passez au suivant sans l'enregistrer.</span>
                  <button type="button" className="ck-btn" onClick={() => setSkippedFlight(lastKey)}>Passer au vol suivant</button>
                </div>
              )}
            </Panel>
          ) : (
            <div className="ck-right">
              {!flight?.takeoffAt && refs.data && prep ? (
                <Panel title="Préparation du vol" led={!validated ? 'warn' : checkLevel === 'danger' ? 'danger' : checkLevel === 'warn' ? 'warn' : 'ok'} className="ck-prep-panel" style={{ ['--i' as string]: 6 }}
                  right={dropRow ? <span className="ck-drop-mini">largage +{Math.round(dropRow.estRel / 60000)} min</span> : undefined}>
                  {validated ? (
                    // préparation validée : le contrôle avant vol prend la place du formulaire (modifiable dans une fenêtre)
                    <>
                      <PreflightList checks={checks} />
                      <div className="ck-save-prep">
                        <span>{prepSummary(refs.data, applied ?? prep)}</span>
                        <button type="button" className="ck-btn" onClick={() => setShowPrep(true)}>Modifier</button>
                      </div>
                    </>
                  ) : (
                    <PrepForm refs={refs.data} prep={prep} onChange={setPrep} onValidate={validatePrep} validated={validated} compact />
                  )}
                </Panel>
              ) : (
              <Panel title="Arrivée" led={cmp?.delayS != null && Math.abs(cmp.delayS) > 300 ? 'warn' : cmp ? 'ok' : null} style={{ ['--i' as string]: 6 }}>
                <div className="ck-eta">
                  {dropRow && (
                    <div className={`ck-drop-badge${flight?.dropAt ? ' is-done' : ''}`}>
                      <span className="ck-drop-badge-label">{flight?.dropAt ? 'Largage effectué' : 'Largage prévu'}</span>
                      <span className="ck-drop-badge-time">{flight?.takeoffAt ? hm(dropTime) : `+${Math.round(dropRow.estRel / 60000)} min`}</span>
                      <span className="ck-drop-badge-sub">{flight?.dropAt ? (flight.dropEstimated ? 'heure déduite' : 'confirmé par le script') : `WP ${dropRow.seq} · ${num(Math.max(0, dropRow.km - (flight?.takeoffAt ? cmp?.progressKm ?? 0 : 0)), 1)} km`}</span>
                    </div>
                  )}
                  <div className="ck-eta-land">
                    <Readout label={flight?.takeoffAt ? 'Atterrissage prévu' : 'Durée prévue'} size="lg"
                      text={flight?.takeoffAt ? hm(cmp?.projectedLandingAt) : est ? chrono(est.points[est.points.length - 1].eta - est.points[0].eta) : '—'} />
                    <span className={`ck-eta-delay${cmp?.delayS != null && Math.abs(cmp.delayS) > 300 ? ' is-warn' : ''}`}>{flight?.takeoffAt ? delayText(cmp?.delayS ?? null) : 'AU SOL'}</span>
                  </div>
                </div>
                {pnr && <NoReturnBlock pnr={pnr} />}
                {next && (
                  <div className="ck-next">
                    <span className="ck-next-label">Prochain point</span>
                    <span className="ck-next-wp">WP {next.seq}{next.drop && <em>largage</em>}</span>
                    <span>{num(Math.max(0, next.km - (cmp?.progressKm ?? 0)), 1)} km · ≈ {hm(projAt(next.estRel))}</span>
                    <span className="ck-dim">prévu {num(next.estMah)} mAh{next.estV != null ? ` · ${num(next.estV, 1)} V` : ''}</span>
                    {headwind != null && (
                      <span className="ck-next-wind">
                        {headwind >= 0 ? 'Vent de face' : 'Vent arrière'} <span className="ck-dim">30 s</span> <b>{num(Math.abs(headwind), 1)} m/s</b>
                        {leg?.headwindMs != null && <span className="ck-dim"> · prévu {leg.headwindMs >= 0 ? 'face' : 'arrière'} {num(Math.abs(leg.headwindMs), 1)}</span>}
                      </span>
                    )}
                  </div>
                )}
              </Panel>
              )}
              <Panel title="Tension et courant" led={vLevel} className="ck-volt" style={{ ['--i' as string]: 7 }}>
                <div className="ck-volt-body">
                  <div className="ck-volt-col">
                    <span className="ck-volt-head">Tension · V</span>
                    <VoltageTape now={t.mainV} est={estVNow} landingMin={cmp?.projectedLandingMinV ?? null} failsafe={FAILSAFE_V} />
                    <Readout label="Actuelle" value={t.mainV} digits={2} unit="V" size="sm" />
                    <Readout label="Mini atterrissage" value={cmp?.projectedLandingMinV ?? null} digits={1} unit="V" size="sm" level={vLevel}
                      sub={est?.landingMinV != null ? `prévu ${num(est.landingMinV, 1)} V` : undefined} />
                    <Readout label="Écart / courbe" value={cmp?.voltageBiasV ?? null} text={cmp?.voltageBiasV != null ? signed(cmp.voltageBiasV, 2) : undefined} unit="V" size="sm" />
                  </div>
                  <div className="ck-volt-col">
                    <span className="ck-volt-head">Courant · A</span>
                    <CurrentTape main={t.mainA} vtol={vtolNow} est={estA} />
                    <Readout label="Principal" value={t.mainA} unit="A" size="sm" sub={vtolNow != null && vtolNow > 0.5 ? `+ VTOL ${num(vtolNow)} A` : undefined} />
                    <Readout label="Moyen 30 s" value={avg30.a} unit="A" size="sm" level={aWarn ? 'warn' : null}
                      sub={estA != null ? `prévu ${num(estA)} A` : cruising ? 'pas de prévision' : 'en croisière'} />
                    <Readout label="Écart / prévu" value={aDevPct} text={aDevPct != null ? `${signed(aDevPct)}` : undefined} unit="%" size="sm" level={aWarn ? 'warn' : null} />
                  </div>
                </div>
              </Panel>
            </div>
          )}

        </main>
      )}

      {showTraining && injector.current && (
        <TrainingPanel injector={injector.current} now={r?.simTime ?? null} time={(x) => hms(x + (t.clockOffsetMs ?? 0))}
          onChange={(e) => { if (e) events.current.push(e); refresh(); }} onClose={() => setShowTraining(false)} />
      )}

      {/* perte de liaison en vol : dernière position connue (tous les onglets), pour l'équipe de récupération */}
      {frozenNow && t.pos && (
        <LastPosition drone={drone?.code ?? 'drone'} lostS={((clockNow ?? Date.now()) - t.lastPacketAt!) / 1000}
          last={{ lat: t.pos.lat, lon: t.pos.lon, relAlt: t.relAlt, heading: t.heading, speed: t.groundspeed, phase: PHASE_LABELS[phase], at: t.lastPacketAt! }}
          estimated={lossEst ? { lat: lossEst.lat, lon: lossEst.lon, nextName: lossEst.nextName } : null} />
      )}

      {showPrep && refs.data && prep && (
        <PrepModal onClose={() => { setShowPrep(false); if (applied) setPrep(applied); }}>
          <PrepForm refs={refs.data} prep={prep} onChange={setPrep} onValidate={validatePrep} validated={validated} />
        </PrepModal>
      )}

      {showTable && cmp && est && (
        <PointsTable cmp={cmp} est={est} winds={winds} takeoffAt={flight?.takeoffAt ?? null} onClose={() => setShowTable(false)} />
      )}

      {/* ================= pied : source, journal, commandes ================= */}
      <footer className="ck-foot">
        <div className="ck-source">
          {mode === 'direct' && bridge ? (
            <>
              <span className="ck-dim" title={`${status?.message ?? ''}${logDir ? `
Dossier des tlogs (secours) : ${logDir}` : ''}`}>{status?.message ?? 'Démarrage…'}</span>
              <button type="button" className="ck-btn" onClick={chooseDir} title="Dossier des tlogs, lu si le flux MAVLink n'arrive pas (logiciel de station sol qui ne verrouille pas son fichier)">Dossier…</button>
            </>
          ) : hasTelemetry && (
            <>
              {r && <span className="ck-progress" title={`${Math.round(r.progress * 100)} %`}><i style={{ width: `${Math.round(r.progress * 100)}%` }} /></span>}
              <label className="ck-btn">Tlogs…<input type="file" accept=".tlog" multiple hidden onChange={(e) => { startReplay(e.target.files); e.target.value = ''; }} /></label>
              {r && !r.done && <button type="button" className="ck-btn" aria-label={r.playing ? 'Pause' : 'Lecture'} onClick={() => (r.playing ? r.pause() : r.play())}>{r.playing ? '❚❚' : '▶'}</button>}
              {r && (
                <select className="ck-select" value={String(r.speed)} onChange={(e) => { r.speed = Number(e.target.value); refresh(); }} aria-label="Vitesse de rejeu">
                  {SPEEDS.map((s) => <option key={s} value={String(s)}>{s === Infinity ? 'Max' : `× ${s}`}</option>)}
                </select>
              )}
              {r && injector.current && (
                <button type="button" className={`ck-btn is-training`} aria-pressed={showTraining} onClick={() => setShowTraining(!showTraining)}
                  title="Mode entraînement : simuler des pannes pendant le rejeu (chute de tension, surconsommation, vent fort, perte de liaison)">
                  Entraînement{Object.keys(injector.current.active).length ? ` · ${Object.keys(injector.current.active).length}` : ''}
                </button>
              )}
            </>
          )}
        </div>
        {(cmp?.reasons.length || pnr?.alert || otherError || estimate.status === 'erreur' || t.missionStale || queue.errors.length || linkError || gps.error || twLevel) ? (
          <ul className="ck-ticker is-alerts" role="alert">
            {t.missionStale && <li className="is-warn">▲ Nouveau plan écrit dans le drone : cliquez « Read » dans Mission Planner (onglet Plan) pour que l'application le lise</li>}
            {cmp?.reasons.map((x, i) => <li key={`${x.level}-${i}`} className={`is-${x.level}`}>{x.level === 'danger' ? '■' : '▲'} {x.text}</li>)}
            {pnr?.alert && <li className={`is-${pnr.level}`}>{pnr.level === 'danger' ? '■' : '▲'} {pnr.alert}</li>}
            {estimate.status === 'erreur' && <li className="is-warn">▲ {estLine} <button type="button" className="ck-btn" onClick={() => setEstimate({ status: 'idle' })}>Relancer</button></li>}
            {otherError && <li className="is-warn">▲ {otherError}</li>}
            {queue.errors.map((e) => <li key={e} className="is-warn">▲ Envoi refusé : {e}</li>)}
            {linkError && <li className="is-warn">▲ {linkError}</li>}
            {gps.error && <li className="is-warn">▲ {gps.error}</li>}
            {traffic.filter((x) => x.level === 'warn' || x.level === 'danger').map((x) => (
              <li key={x.f.user_id} className={`is-${x.level}`}>{x.level === 'danger' ? '■' : '▲'} Trafic : {x.f.drone_code} à {num(x.distKm ?? 0, 1)} km{x.dAlt != null ? ` (${x.dAlt >= 0 ? '+' : '−'}${num(Math.abs(Math.round(x.dAlt)))} m)` : ''}{x.gps ? '' : ', position estimée'}</li>
            ))}
            {(windNow.check?.level === 'warn' || windNow.check?.level === 'danger') && <li className={`is-${windNow.check.level}`}>{windNow.check.level === 'danger' ? '■' : '▲'} {windNow.check.text}</li>}
          </ul>
        ) : (
          <ul className="ck-ticker" aria-live="polite">
            {lastEvents.map((e) => <li key={`${e.t}-${e.text}`}><span>{hms(e.t + (t.clockOffsetMs ?? 0))}</span>{e.text}</li>)}
          </ul>
        )}
        <div className="ck-cmds">
          {offlineSince != null && (
            <span className="ck-queue" title="Pas de connexion au serveur : drones, packs, équipage et CSB viennent de la dernière copie gardée sur ce portable. Le vol sera mis en file d'attente et envoyé au retour du réseau.">
              Données hors ligne du {new Date(offlineSince + 3 * 3600e3).toISOString().slice(8, 10)}/{new Date(offlineSince + 3 * 3600e3).toISOString().slice(5, 7)} {hm(offlineSince)}
            </span>
          )}
          {queue.jobs.length > 0 && (
            <span className="ck-queue" title={queue.jobs.map((j) => j.label).join('\n')}>
              {queue.jobs.length} vol{queue.jobs.length > 1 ? 's' : ''} en attente d'envoi
            </span>
          )}
          {checkResult && checkResult.pending > 0 && !flying && (
            <button type="button" className="ck-btn ck-queue" onClick={openCheckWindow}
              title={`Vérification des tlog de ce poste (${new Date(checkResult.at + 3 * 3600e3).toISOString().slice(8, 10)}/${new Date(checkResult.at + 3 * 3600e3).toISOString().slice(5, 7)} ${hm(checkResult.at)}) : ${checkResult.missing} vol(s) non enregistré(s), ${checkResult.mismatched} avec des valeurs différentes. Ouvre la fenêtre de vérification.`}>
              {checkResult.pending} vol{checkResult.pending > 1 ? 's' : ''} à vérifier
            </button>
          )}
          {update?.state === 'prete' && (
            <button type="button" className="ck-btn is-accent" disabled={flying}
              onClick={() => { void bridge?.installUpdate?.(); }}
              title={flying ? "Mise à jour installée à la fermeture de l'application (pas de redémarrage en vol)" : `Installer la version ${update.version} maintenant (l'application redémarre)`}>
              Mise à jour {update.version} · {flying ? 'à la fermeture' : 'redémarrer'}
            </button>
          )}
          {gps.sharing && (linkLost
            ? <span className="ck-dim" title="Liaison télémétrie perdue : la position n'est plus rafraîchie, les autres portables la voient vieillir">○ partage suspendu</span>
            : <span className="ck-dim" title="Position GPS du drone visible par le drone port (page Planification)">● partagé</span>)}
          {newerAvailable && (
            <span className="ck-queue" title={`Version ${latestVersion} disponible (installée : ${appVersion}). Installez-la avec l'installateur fourni, au sol.`}>
              v{latestVersion} disponible : à installer
            </span>
          )}
          {appVersion && <span className="ck-dim" title={update?.state === 'erreur' ? `Mise à jour : ${update.message}` : update?.state === 'telechargement' ? `Téléchargement de la version ${update.version}…` : "Version de l'application Windows"}>v{appVersion}{update?.state === 'telechargement' ? ' ↓' : ''}</span>}
          {hasTelemetry && (
            <button type="button" className={`ck-btn${testMode ? ' is-test' : ''}`} aria-pressed={testMode} disabled={training}
              onClick={() => setTestOverride(!testMode)}
              title={testMode ? "Mode essai : aucun vol n'est enregistré, la position n'est pas partagée. Cliquez pour enregistrer normalement." : 'Passer en mode essai (simulateur, formation) : rien ne sera enregistré'}>
              {testMode ? 'Essai' : 'Mode réel'}
            </button>
          )}
          <div className={`ck-voice${speaking ? ' is-speaking' : ''}`}>
            <button type="button" className={`ck-btn${voice.on ? ' is-accent' : ''}`} aria-pressed={voice.on} onClick={() => setVoiceSettings({ on: !voice.on })}
              title={!voice.on ? 'Annonces vocales coupées' : piperVoices?.length && voiceEngine() !== 'navigateur' ? 'Annonces vocales des alertes (voix Piper hors ligne)' : 'Annonces vocales des alertes (voix du navigateur : Piper disponible dans l\'application Windows)'}>
              <span className="ck-eq" aria-hidden="true"><i /><i /><i /></span>{voice.on ? 'Voix' : 'Voix coupée'}
            </button>
            {voice.on && (
              <>
                {!!piperVoices?.length && (
                  <select className="ck-select" value={voice.voice} onChange={(e) => setVoiceSettings({ voice: e.target.value })} aria-label="Voix des annonces">
                    {PIPER_VOICES.filter((v) => piperVoices.includes(v.id)).map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                  </select>
                )}
                <button type="button" className="ck-btn" onClick={() => speak('Attention : consommation 12 pour cent au-dessus de l\'estimation.')}>Tester</button>
              </>
            )}
          </div>
          {bridge && <button type="button" className="ck-btn" onClick={() => { const m = mode === 'direct' ? 'rejeu' : 'direct'; setMode(m); if (m === 'rejeu') reset(); }}>{mode === 'direct' ? 'Rejeu' : 'Direct'}</button>}
          <button type="button" className="ck-btn" onClick={toggleFullscreen}>{fullscreen ? 'Quitter le plein écran' : 'Plein écran'}</button>
          {gcsUi ? (
            <AccountMenu name={myPilot?.full_name?.trim() || session.user.email || 'Pilote'} email={session.user.email ?? ''} portName={myPort?.name ?? null}
              remembered={!!gcsUi.current} blocked={switchBlocked}
              onSwitch={() => gcsUi.openSwitch({ warn: switchWarn })} onPin={gcsUi.openPin}
              onSite={() => { void bridge?.openSite?.('/'); }} onLogout={gcsUi.logout}
              onLogs={bridge?.openLogs ? () => { void bridge.openLogs!(); } : undefined}
              onCheck={bridge?.tlogList ? openCheckWindow : undefined} />
          ) : (
            <button type="button" className="ck-btn" onClick={() => navigate('/')} title="Retour à l'application" aria-label="Retour à l'application">✕</button>
          )}
        </div>
      </footer>
    </div>
  );
}

/** écart de tension réel − prévu au même point : en dessous de la courbe = moins de marge avant le failsafe */
const vDevLevel = (d: number | null): CkLevel | null => (d == null ? null : d < -1 ? 'danger' : d < -0.5 ? 'warn' : 'ok');

/** Tableau compact des points (colonne de gauche) : mAh et tension prévus / réels et écarts, ligne « maintenant » en vol */
function WaypointTable({ cmp, takeoffAt, live }: {
  cmp: Comparison;
  takeoffAt: number | null;
  live: { km: number; estMah: number | null; realMah: number; estV: number | null; realV: number | null } | null;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  // le point en cours reste visible (centré) quand il change
  useEffect(() => {
    const box = wrap.current;
    const row = box?.querySelector<HTMLElement>('tr.is-live, tr.is-current');
    if (!box || !row) return;
    box.scrollTo({ top: Math.max(0, row.offsetTop - box.clientHeight / 2 + row.offsetHeight), behavior: 'smooth' });
  }, [cmp.currentRow]);
  const last = cmp.rows.length - 1;
  /** passage réel et retard, sinon heure projetée (horaire prévu + retard actuel), sinon minutes depuis le décollage */
  const timeCell = (r: Comparison['rows'][number], i: number) => {
    if (r.pass) {
      const late = i > 0 && r.pass.delayS > 300;
      return (
        <td className="ck-wp-time">
          <b>{hm(r.pass.t)}</b>
          {i > 0 && <small style={{ color: late ? CK.warn : undefined }}>{Math.abs(r.pass.delayS) < 30 ? "à l'heure" : `${signed(Math.round(r.pass.delayS / 60))} min`}</small>}
        </td>
      );
    }
    return <td className="ck-wp-time is-future">{takeoffAt != null ? `≈${hm(takeoffAt + r.estRel + (cmp.delayS ?? 0) * 1000)}` : `+${Math.round(r.estRel / 60000)} min`}</td>;
  };
  const mahCell = (d: number | null, pct: number | null) => {
    if (d == null) return <td className="ck-wp-dev" />;
    const lvl = devLevel(pct);
    return (
      <td className="ck-wp-dev" style={{ color: lvl && lvl !== 'ok' ? levelColor(lvl) : undefined }}>
        <b>{signed(d)}</b>{pct != null && <small>{signed(pct)} %</small>}
        {pct != null && <i className={`ck-wp-bar ${pct < 0 ? 'is-neg' : 'is-pos'}`} style={{ width: `${Math.min(50, Math.abs(pct) * (50 / 30))}%`, background: lvl && lvl !== 'ok' ? levelColor(lvl) : CK.real }} />}
      </td>
    );
  };
  const vCell = (d: number | null) => (
    <td className="ck-wp-dev" style={{ color: d != null && vDevLevel(d) !== 'ok' ? levelColor(vDevLevel(d)) : undefined }}>{d != null ? <b>{signed(d, 2)}</b> : ''}</td>
  );
  const liveRow = live && (
    <tr className="is-live" key="live">
      <th><span className="ck-wp-name"><i className="ck-live-dot" />Maintenant</span><small>{num(live.km, 1)} km</small></th>
      <td className="ck-wp-time">{cmp.delayS != null && Math.abs(cmp.delayS) >= 30 ? <><b>{signed(Math.round(cmp.delayS / 60))}</b><small>min</small></> : <small>à l'heure</small>}</td>
      <td className="is-est">{live.estMah != null ? num(live.estMah) : '—'}</td>
      <td className="is-real">{num(live.realMah)}</td>
      {mahCell(live.estMah != null ? live.realMah - live.estMah : null, cmp.deviationPct)}
      <td className="is-est">{live.estV != null ? num(live.estV, 2) : '—'}</td>
      <td className="is-real">{live.realV != null ? num(live.realV, 2) : '—'}</td>
      {vCell(live.estV != null && live.realV != null ? live.realV - live.estV : null)}
    </tr>
  );
  return (
    <div ref={wrap} className="ck-wps-body">
      <table className="ck-wp-table">
        <colgroup><col className="c-pt" /><col className="c-time" /><col span={3} /><col span={3} /></colgroup>
        <thead>
          <tr className="ck-wp-groups">
            <th colSpan={2} />
            <th colSpan={3}>Consommation · mAh</th>
            <th colSpan={3}>Tension · V</th>
          </tr>
          <tr>
            <th>Point</th><th>Heure</th>
            <th className="is-est">Prévu</th><th className="is-real">Réel</th><th>Écart</th>
            <th className="is-est">Prévue</th><th className="is-real">Réelle</th><th>Écart</th>
          </tr>
        </thead>
        <tbody>
          {cmp.rows.map((r, i) => {
            const passed = !!r.pass;
            const cls = `${i === cmp.currentRow ? 'is-current' : passed ? 'is-passed' : 'is-todo'}${r.drop ? ' is-drop' : ''}`;
            const row = (
              <tr key={`${r.seq}-${i}`} className={cls}>
                <th>
                  <span className="ck-wp-name">{i === 0 ? 'Départ' : i === last ? 'Arrivée' : `WP ${r.seq}`}{r.drop && <em className="ck-drop-tag">largage</em>}</span>
                  <small>{num(r.km, 1)} km</small>
                </th>
                {timeCell(r, i)}
                <td className="is-est">{num(r.estMah)}</td>
                <td className="is-real">{passed ? num(r.pass!.mah) : ''}</td>
                {mahCell(passed && i > 0 ? r.pass!.mah - r.estMah : null, r.deltaPct)}
                <td className="is-est">{r.estV != null ? num(r.estV, 2) : '—'}</td>
                <td className="is-real">{r.pass?.v != null ? num(r.pass.v, 2) : ''}</td>
                {vCell(r.pass?.v != null && r.estV != null ? r.pass.v - r.estV : null)}
              </tr>
            );
            return i === cmp.currentRow && liveRow ? [liveRow, row] : row;
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Tableau complet des points : horaire, consommation et tension prévus / réels, vent prévu */
function PointsTable({ cmp, est, winds, takeoffAt, onClose }: {
  cmp: Comparison; est: WindpathEstimate; winds: Map<number, { ms: number; dir: number | null }>; takeoffAt: number | null; onClose: () => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    const row = cmp.currentRow != null ? wrap.current?.querySelector<HTMLElement>(`tr[data-row="${cmp.currentRow}"]`) : null;
    if (row && wrap.current) wrap.current.scrollTop = Math.max(0, row.offsetTop - wrap.current.clientHeight / 2);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const last = cmp.rows.length - 1;
  const planned = (rel: number) => (takeoffAt != null ? hm(takeoffAt + rel) : `+${Math.round(rel / 60000)} min`);
  const projected = (rel: number) => (takeoffAt != null ? hm(takeoffAt + rel + (cmp.delayS ?? 0) * 1000) : '—');
  return (
    <div className="ck-modal" role="dialog" aria-modal="true" aria-label="Tableau des points" onClick={onClose}>
      <div className="ck-modal-box" onClick={(e) => e.stopPropagation()}>
        <header className="ck-modal-head">
          <span className="ck-led is-info" />
          <span className="ck-panel-title">Points de la mission · estimation WindPath et réel</span>
          <span className="ck-modal-meta">{cmp.rows.length} points · {num(est.totalKm, 1)} km · prévu {num(est.totalMah)} mAh</span>
          <button type="button" className="ck-btn" onClick={onClose} aria-label="Fermer">✕ Fermer</button>
        </header>
        <div ref={wrap} className="ck-modal-body">
          <table className="ck-points">
            <thead>
              <tr>
                <th>Point</th><th>km</th><th>Vent prévu</th><th>Vent mesuré</th>
                <th>Heure prévue</th><th>Heure projetée</th><th>Passage réel</th><th>Écart horaire</th>
                <th>mAh prévus</th><th>mAh réels</th><th>Écart mAh</th><th>Écart %</th>
                <th>V prévue</th><th>V réelle</th>
              </tr>
            </thead>
            <tbody>
              {cmp.rows.map((r, i) => {
                const lvl = devLevel(r.deltaPct);
                const wind = est.points[i]?.windMs;
                const wdir = est.points[i]?.windDir;
                const mw = winds.get(r.seq);
                return (
                  <tr key={`${r.seq}-${i}`} data-row={i} className={`${i === cmp.currentRow ? 'is-current' : r.pass ? 'is-passed' : ''}${r.drop ? ' is-drop' : ''}`}>
                    <th>{i === 0 ? 'Départ' : i === last ? 'Arrivée' : `WP ${r.seq}`}{r.drop && <em className="ck-drop-tag">largage</em>}</th>
                    <td>{num(r.km, 1)}</td>
                    <td>{wind != null ? `${num(wind, 1)} m/s${wdir != null ? ` ${cardinal(wdir)}` : ''}` : '—'}</td>
                    <td>{mw ? `${num(mw.ms, 1)} m/s${mw.dir != null ? ` ${cardinal(mw.dir)}` : ''}` : ''}</td>
                    <td>{planned(r.estRel)}</td>
                    <td>{r.pass || (cmp.currentRow != null && i < cmp.currentRow) ? '' : projected(r.estRel)}</td>
                    <td>{r.pass ? hm(r.pass.t) : ''}</td>
                    <td>{r.pass && i > 0 ? (Math.abs(r.pass.delayS) < 30 ? '0' : `${signed(Math.round(r.pass.delayS / 60))} min`) : ''}</td>
                    <td>{num(r.estMah)}</td>
                    <td>{r.pass ? num(r.pass.mah) : ''}</td>
                    <td style={{ color: lvl ? levelColor(lvl) : undefined }}>{r.pass && i > 0 ? signed(r.pass.mah - r.estMah) : ''}</td>
                    <td style={{ color: lvl ? levelColor(lvl) : undefined }}>{r.deltaPct != null ? `${signed(r.deltaPct)} %` : ''}</td>
                    <td>{r.estV != null ? num(r.estV, 2) : '—'}</td>
                    <td>{r.pass?.v != null ? num(r.pass.v, 2) : ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <footer className="ck-modal-foot ck-dim">
          Vent mesuré = moyenne du vent estimé par le drone sur le tronçon qui arrive au point · heure prévue = horaire WindPath depuis le décollage · heure projetée = horaire prévu + retard actuel · mAh = batterie principale depuis l'armement · Échap pour fermer
        </footer>
      </div>
    </div>
  );
}

/** Fenêtre de la préparation (en vol et au bilan) ; Échap ou clic à côté pour fermer sans valider */
function PrepModal({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="ck-modal" role="dialog" aria-modal="true" aria-label="Préparation du vol" onClick={onClose}>
      <div className="ck-modal-box is-narrow" onClick={(e) => e.stopPropagation()}>
        <header className="ck-modal-head">
          <span className="ck-led is-info" />
          <span className="ck-panel-title">Préparation du vol</span>
          <span className="ck-modal-meta">valeurs enregistrées avec le vol</span>
          <button type="button" className="ck-btn" onClick={onClose} aria-label="Fermer">✕ Fermer</button>
        </header>
        <div className="ck-modal-body is-pad">{children}</div>
      </div>
    </div>
  );
}

/** Après l'atterrissage : estimation contre réel par tronçon, et valeurs du vol qui seront enregistrées */
function Debrief({ f, cmp, est, drone, refs, prep, testMode, health, onEdit, onQrfCause, onOpen, myPilotId, onSwitchTo, droneNow }: {
  f: FlightSummary; cmp: Comparison | null; est: WindpathEstimate | null; drone: Drone | null; testMode: boolean;
  health: { summary: HealthSummary; findings: HealthFinding[] } | null;
  refs: PrepRefs | null; prep: Prep | null; onEdit: () => void; onQrfCause: (c: QrfCause | '') => void; onOpen: (id: string, crm: boolean) => void;
  /** fiche pilote du compte connecté : le visa « pilote » du CRM ne peut être signé que par le commandant de bord */
  myPilotId: string | null;
  /** application GCS : passer au compte du commandant (code PIN) */
  onSwitchTo?: (target: { pilotId: string; name: string }) => void;
  /** compteur et tension actuels du drone (fin non observée : aide à la saisie, faux si le drone a redémarré) */
  droneNow?: { mah: number | null; v: number | null } | null;
}) {
  const ff = toFlightFields(f);
  // fin non observée : heure d'atterrissage, compteur et tension de fin relevés par le pilote
  const endUnknown = f.disarmedAt === null && f.lostAt != null;
  const [endLanding, setEndLanding] = useState('');
  const [endMah, setEndMah] = useState('');
  const [endV, setEndV] = useState('');
  const endMahN = endMah.trim() ? Number(endMah.replace(/\s/g, '').replace(',', '.')) : null;
  const endVN = endV.trim() ? Number(endV.replace(',', '.')) : null;
  const endReady = !endUnknown || (/^\d{2}:\d{2}$/.test(endLanding) && endMahN != null && endMahN > 0);
  const estLandingAt = endUnknown && est && est.points.length > 1 && f.takeoffAt !== null
    ? f.takeoffAt + (est.points[est.points.length - 1].eta - est.points[0].eta) + (cmp?.delayS ?? 0) * 1000 : null;
  const warnings = flightWarnings(f);
  const saved = useSavedFlight(drone ? flightKey(drone.id, f) : null, testMode ? null : tlogKey(f));
  const savedId = saved.id;
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [closing, setClosing] = useState<'idle' | 'confirm' | 'busy'>('idle');
  const missing = prep ? prepProblems(prep) : ['préparation'];
  const save = async () => {
    if (!drone || !refs || !prep || testMode) return;
    setSaving(true);
    setSaveError(null);
    setNote(null);
    try {
      const res = await saveTlogFlight({ drone, f, prep, refs, est, warnings, health,
        endFix: endUnknown && endMahN != null ? { landingTime: endLanding, mah: endMahN, voltage: endVN } : null });
      const label = `${drone.code} ${ff.flight_date} ${ff.takeoff_time.slice(0, 5)}`;
      if (res.queued) { saved.setQueued(true); gcsLog('warn', `Vol ${label} mis en file d'attente (hors ligne)`); }
      else {
        saved.setId(res.id);
        gcsLog('info', `Vol ${label} enregistré${res.manual ? ' (déjà saisi à la main, non recréé)' : ''} : ${res.id}`);
        if (res.manual) setNote("Ce vol avait déjà été saisi à la main : il n'a pas été recréé.");
      }
    } catch (e) {
      gcsLog('error', `Enregistrement du vol refusé : ${(e as Error).message}`);
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  /** clôture (heures au carnet de vol, vol verrouillé) puis CRM à signer dans une autre fenêtre */
  const closeAndCrm = async () => {
    if (!savedId) return;
    setClosing('busy');
    setSaveError(null);
    try {
      const { error } = await supabase.rpc('close_flight', { p_id: savedId });
      if (error && !/déjà clôturé/i.test(error.message)) throw new Error(error.message);
      onOpen(savedId, true);
      setClosing('idle');
    } catch (e) {
      setSaveError((e as Error).message);
      setClosing('idle');
    }
  };
  const commander = prep?.pilot1 ? refs?.pilots.find((p) => p.id === prep.pilot1) ?? null : null;
  const otherCommander = commander && commander.id !== myPilotId ? commander : null;
  const pe = est && f.takeoffAt !== null ? planEstimate(est, f.takeoffAt) : null;
  const takeoff = f.takeoffAt!;
  const dropRow = cmp?.rows.find((r) => r.drop) ?? null;
  const last = cmp?.rows[cmp.rows.length - 1] ?? null;
  const atDrop = f.dropAt !== null ? f.series.find((s) => s.t >= f.dropAt!)?.mah ?? null : null;
  const lines: { label: string; e: number | null; r: number | null }[] = [];
  // fin non observée : le compteur s'arrête à la coupure, la fin du vol est inconnue (pas d'écart total trompeur)
  if (dropRow && last) {
    lines.push({ label: 'Aller', e: dropRow.estMah, r: atDrop });
    lines.push({ label: 'Retour', e: last.estMah - dropRow.estMah, r: atDrop !== null && !endUnknown ? f.mah - atDrop : null });
  }
  if (endUnknown && cmp?.estNow != null) lines.push({ label: 'À la coupure', e: cmp.estNow, r: cmp.realNow });
  if (last) lines.push({ label: 'Total', e: last.estMah, r: endUnknown ? null : f.mah });
  if (est) lines.push({ label: 'VTOL', e: est.vtolUnmetered.takeoff + est.vtolUnmetered.landing, r: f.vtolSource ? f.vtolMah : null });
  const pct = (e: number | null, r: number | null) => (e && r != null ? ((r - e) / e) * 100 : null);
  const fields: [string, string][] = [
    ['Drone', drone?.code ?? 'à choisir en haut'],
    ['Décollage', f.startedInFlight ? `≈ ${(est ? estimateTakeoff(est, f) : null) != null ? hm(estimateTakeoff(est!, f)) : ff.takeoff_time.slice(0, 5)} (estimé)` : ff.takeoff_time.slice(0, 5)],
    ['Largage', ff.drop_time ? `${ff.drop_time.slice(0, 5)}${f.dropEstimated ? ' (est.)' : ''}` : '—'],
    ['Atterrissage', ff.landing_time?.slice(0, 5) ?? (endUnknown ? 'non observé' : '—')],
    ['Durée', chrono(f.disarmedAt !== null ? f.disarmedAt - takeoff : null)],
    ...(endUnknown ? [['Coupure', `${hm(f.lostAt)} (dernière donnée)`] as [string, string]] : []),
    ['Tension', `${ff.voltage_start_v != null ? num(ff.voltage_start_v, 2) : '—'} → ${ff.voltage_end_v != null ? num(ff.voltage_end_v, 2) : '—'} V`],
    ['Compteur', ff.consumption_mah != null ? `${num(ff.consumption_mah)} mAh${endUnknown ? ' à la coupure' : ''}` : '—'],
    ['Distance', `${num(ff.distance_km, 1)} km`],
    ['Vent mesuré', ff.avg_wind_ms != null ? `${num(ff.avg_wind_ms, 1)} m/s ${cardinal(ff.wind_direction_deg)}` : '—'],
    ['Vent prévu', pe?.windMs != null ? `${num(pe.windMs, 1)} m/s ${cardinal(pe.windDirectionDeg)}` : '—'],
    ['QRF', ff.qrf ? `oui ${ff.qrf_time?.slice(0, 5)}` : 'non'],
  ];
  return (
    <div className="ck-debrief">
      <table className="ck-table">
        <thead><tr><th>mAh</th><th>Prévu</th><th>Réel</th><th>Écart</th><th>%</th></tr></thead>
        <tbody>
          {lines.map((l) => {
            const p = pct(l.e, l.r);
            return (
              <tr key={l.label}>
                <th>{l.label}</th><td>{l.e != null ? num(l.e) : '—'}</td><td>{l.r != null ? num(l.r) : '—'}</td>
                <td style={{ color: p == null ? undefined : levelColor(devLevel(p)) }}>{l.e != null && l.r != null ? signed(l.r - l.e) : '—'}</td>
                <td style={{ color: p == null ? undefined : levelColor(devLevel(p)) }}>{p != null ? `${signed(p)} %` : '—'}</td>
              </tr>
            );
          })}
          {est && (
            <tr><th>V finale</th><td>{est.finalV != null ? num(est.finalV, 2) : '—'}</td><td>{f.voltageEnd != null ? num(f.voltageEnd, 2) : '—'}</td>
              <td>{est.finalV != null && f.voltageEnd != null ? `${signed(f.voltageEnd - est.finalV, 2)} V` : '—'}</td><td /></tr>
          )}
        </tbody>
      </table>
      <dl className="ck-fields">
        {fields.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      </dl>
      {warnings.length > 0 && <ul className="ck-warnings">{warnings.map((w) => <li key={w}>▲ {w}</li>)}</ul>}
      {health && <HealthFindings findings={health.findings} flightId={savedId} droneId={drone?.id ?? null} flightLabel={`${ff.flight_date.split('-').reverse().join('/')} ${ff.takeoff_time.slice(0, 5)}`} onOpen={(id) => window.open(`#/ordres-travail/${id}`, '_blank')} />}
      <div className="ck-save">
        <div className="ck-save-prep">
          <span>{prep && refs ? prepSummary(refs, prep) : 'préparation non chargée'}</span>
          {!savedId && !saved.queued && <button type="button" className="ck-btn" onClick={onEdit} disabled={!prep}>Modifier</button>}
        </div>
        {endUnknown && !savedId && !saved.queued && (
          <div className="ck-endfix">
            <b>Fin du vol non observée : relevez ces valeurs</b>
            <label className="ck-field is-inline">
              <span>Atterrissage<b>*</b></span>
              <input type="time" className="ck-select" value={endLanding} onChange={(e) => setEndLanding(e.target.value.slice(0, 5))} />
              {estLandingAt != null && <small className="ck-dim">prévu ≈ {hm(estLandingAt)}</small>}
            </label>
            <label className="ck-field is-inline">
              <span>Compteur mAh<b>*</b></span>
              <input type="text" inputMode="numeric" className="ck-select" value={endMah} onChange={(e) => setEndMah(e.target.value)} placeholder="batterie principale" />
              {droneNow?.mah != null && droneNow.mah > f.mah && (
                <button type="button" className="ck-btn" onClick={() => setEndMah(String(Math.round(droneNow.mah!)))}
                  title="Compteur actuel du drone : juste seulement s'il n'a pas été redémarré depuis le vol">
                  drone : {num(droneNow.mah)}
                </button>
              )}
            </label>
            <label className="ck-field is-inline">
              <span>Tension de fin</span>
              <input type="text" inputMode="decimal" className="ck-select" value={endV} onChange={(e) => setEndV(e.target.value)} placeholder="V (facultatif)" />
              {droneNow?.v != null && (
                <button type="button" className="ck-btn" onClick={() => setEndV(num(droneNow.v!, 2))} title="Tension actuelle du drone, au repos">
                  drone : {num(droneNow.v, 2)} V
                </button>
              )}
            </label>
          </div>
        )}
        {ff.qrf && !savedId && !saved.queued && (
          <label className="ck-field is-inline">
            <span>Cause du QRF<b>*</b></span>
            <select className="ck-select" value={prep?.qrfCause ?? ''} onChange={(e) => onQrfCause(e.target.value as QrfCause | '')}>
              <option value="">— à choisir —</option>
              <option value="meteo">Météo</option><option value="technique">Technique</option><option value="autre">Autre</option>
            </select>
          </label>
        )}
        {savedId ? (
          <div className="ck-save-done">
            <span>✓ Vol enregistré</span>
            <button type="button" className="ck-btn" onClick={() => onOpen(savedId, false)}>Ouvrir la fiche</button>
            {closing === 'confirm' ? (
              <div className="ck-confirm">
                <span>Clôturer : les heures vont au carnet de vol et le vol n'est plus modifiable.</span>
                <button type="button" className="ck-btn is-primary" onClick={closeAndCrm}>Confirmer</button>
                <button type="button" className="ck-btn" onClick={() => setClosing('idle')}>Annuler</button>
              </div>
            ) : (
              <button type="button" className="ck-btn is-accent" disabled={closing === 'busy'} onClick={() => setClosing('confirm')}>
                {closing === 'busy' ? 'Clôture…' : 'Clôturer et signer le CRM'}
              </button>
            )}
            {otherCommander && (
              <div className="ck-commander">
                <span>Visa pilote du CRM : à signer par <b>{otherCommander.full_name}</b>, commandant de bord.</span>
                {onSwitchTo && (
                  <button type="button" className="ck-btn" onClick={() => onSwitchTo({ pilotId: otherCommander.id, name: otherCommander.full_name })}>
                    Passer au compte de {otherCommander.full_name.split(' ')[0]}
                  </button>
                )}
              </div>
            )}
          </div>
        ) : saved.queued ? (
          <div className="ck-save-queued" role="status">
            <span>⧗ Hors ligne : vol mis en attente sur ce poste</span>
            <span className="ck-dim">Il sera envoyé automatiquement au retour du réseau (même si l'application est fermée puis rouverte).</span>
          </div>
        ) : testMode ? (
          <span className="ck-prep-missing">Mode essai : ce vol ne sera pas enregistré (bouton « Essai » en bas pour enregistrer un vrai vol).</span>
        ) : (
          <>
            {!drone && <span className="ck-prep-missing">▲ choisissez le drone en haut à gauche</span>}
            {drone && missing.length > 0 && <span className="ck-prep-missing">▲ à compléter : {missing.join(', ')}</span>}
            {!endReady && <span className="ck-prep-missing">▲ fin du vol non observée : saisissez l'heure d'atterrissage et le compteur mAh</span>}
            <button type="button" className="ck-btn is-primary ck-save-btn" onClick={save}
              disabled={saving || !drone || !prep || missing.length > 0 || (ff.qrf && !prep?.qrfCause) || !endReady}>
              {saving ? 'Enregistrement…' : 'Enregistrer le vol'}
            </button>
          </>
        )}
        {note && <span className="ck-dim" role="status">{note}</span>}
        {saveError && <span className="ck-prep-missing" role="alert">▲ {saveError}</span>}
      </div>
      <p className="ck-dim">mAh = batterie principale depuis l'armement</p>
    </div>
  );
}
