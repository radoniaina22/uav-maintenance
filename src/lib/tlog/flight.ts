// Détection automatique des phases d'un vol Tango 4 VTOL à partir des paquets d'un tlog.
// Le suivi est indépendant du fichier : si Mission Planner se reconnecte en vol et ouvre un nouveau tlog,
// on continue de pousser les paquets dans le même FlightTracker (les compteurs mAh du drone courent
// depuis son démarrage, donc les écarts restent justes).
//
// Repères utilisés (ArduPlane 4.5 + script de largage) :
//  - armement / désarmement : HEARTBEAT.base_mode ;
//  - décollage : altitude relative > 1 m après armement ;
//  - fin de transition : STATUSTEXT « Transition done » (à défaut : vitesse air > 18 m/s) ;
//  - largage : STATUSTEXT « PAYLOAD: Trigger released » (script), à défaut sortie servo 15 > 1700 µs ;
//  - début d'atterrissage : « VTOL airbrake », « Mission: N VTOLLand » ou passage en mode Q* après la transition ;
//  - fin : désarmement ; la tension de fin est la tension au repos dans les 20 s qui suivent.
// Batteries : BATTERY_STATUS id 0 = batterie principale (croisière), qui ne voit pas les moteurs VTOL.
// Énergie VTOL : capteurs BATTERY_STATUS ids 1+ quand ils existent (MAL3 : BATT2/BATT3, 2 moteurs chacun),
// sinon intégration du courant des ESC des moteurs de sustentation (MAL2 : ESC 5-8, message ESC_TELEMETRY_5_TO_8).
// Les compteurs mAh ne repartent pas de 0 à l'armement : on travaille toujours en écarts par rapport à l'armement.

import type { TlogPacket, MissionItem } from './mavlink.ts';
import {
  MSG, PLANE_MODES,
  heartbeat, systemTime, globalPosition, servoOutput, missionCurrent, missionItemReached, missionCount,
  missionItemInt, missionRequest, missionAck, vfrHud, batteryStatus, wind, statusText, escCurrents,
} from './mavlink.ts';

export type PhaseId = 'sol' | 'decollage' | 'croisiere' | 'retour' | 'atterrissage' | 'pose';

export const PHASE_LABELS: Record<PhaseId, string> = {
  sol: 'Au sol',
  decollage: 'Décollage VTOL',
  croisiere: 'Croisière aller',
  retour: 'Croisière retour',
  atterrissage: 'Atterrissage VTOL',
  pose: 'Posé',
};

export interface Sample {
  t: number;
  /** tension batterie principale (V) */
  v: number | null;
  /** courant batterie principale (A) */
  a: number | null;
  /** mAh batterie principale depuis l'armement */
  mah: number;
  /** courant VTOL (A, somme des bras) */
  vtolA: number | null;
  /** mAh VTOL depuis l'armement */
  vtolMah: number;
  relAlt: number | null;
  lat: number | null;
  lon: number | null;
  airspeed: number | null;
  groundspeed: number | null;
  windSpeed: number | null;
  /** direction d'où vient le vent mesuré (°) */
  windDir: number | null;
  wp: number | null;
  phase: PhaseId;
}

export interface PhaseStat {
  id: PhaseId;
  start: number;
  end: number;
  mah: number;
  vtolMah: number;
  vStart: number | null;
  vEnd: number | null;
  /** phase en cours (vol en direct) */
  open: boolean;
}

export interface WaypointPass {
  seq: number;
  t: number;
  mah: number;
  vtolMah: number;
  v: number | null;
  distKm: number;
}

export interface FlightEvent {
  t: number;
  text: string;
}

export interface FlightSummary {
  vehicle: { sysid: number; boardUid: string | null; firmware: string | null };
  /** décalage horloge GPS du drone − horloge du PC (ms), déjà appliqué à toutes les heures */
  clockOffsetMs: number | null;
  armedAt: number;
  takeoffAt: number | null;
  transitionAt: number | null;
  dropAt: number | null;
  landingStartAt: number | null;
  /** désarmement (null si le fichier s'arrête avant) */
  disarmedAt: number | null;
  /** désarmement vu ; faux si la télémétrie s'arrête en vol */
  complete: boolean;
  /** télémétrie perdue en vol et jamais retrouvée drone armé : heure de la dernière donnée (fin de vol non observée) */
  lostAt: number | null;
  /** largage non vu (hors portée radio) mais la mission est passée au-delà : heure estimée */
  dropEstimated: boolean;
  /** le suivi a commencé drone déjà armé : énergie et tension de départ sous-estimées */
  startedInFlight: boolean;
  /** jamais décollé (armement au sol) */
  neverAirborne: boolean;
  voltageStart: number | null;
  voltageEnd: number | null;
  voltageMin: { v: number; t: number } | null;
  /** mAh batterie principale depuis l'armement */
  mah: number;
  /** compteur mAh de la batterie principale depuis la mise sous tension, en fin de vol :
   *  c'est la valeur que les pilotes relèvent (consommation du pack, y compris avant l'armement) */
  mahCounter: number | null;
  vtolMah: number;
  phases: PhaseStat[];
  passes: WaypointPass[];
  distanceKm: number;
  maxRelAlt: number;
  /** altitude AMSL médiane en croisière (m) */
  cruiseAltAmsl: number | null;
  /** altitude relative médiane en croisière (m) */
  cruiseRelAlt: number | null;
  avgWindMs: number | null;
  /** direction moyenne d'où vient le vent (°) */
  windDirDeg: number | null;
  avgAirspeed: number | null;
  /** source de l'énergie VTOL : capteurs de courant dédiés, ESC, ou aucune */
  vtolSource: 'batterie' | 'esc' | null;
  /** remises des gaz (nouvelle transition pendant un atterrissage, ex. failsafe batterie → RTL) */
  goArounds: number;
  /** passage en RTL/QRTL ou saut de mission avant le largage : retour anticipé probable */
  qrf: { t: number; mode: string } | null;
  mission: MissionItem[] | null;
  /** point du largage prévu par la mission (point de navigation précédant DO_SET_SERVO 15) */
  dropPoint: { lat: number; lon: number; seq: number } | null;
  home: { lat: number; lon: number } | null;
  events: FlightEvent[];
  gaps: { t: number; seconds: number }[];
  series: Sample[];
}

/**
 * État d'un vol en cours gardé par l'application GCS (localStorage), pour le reprendre si le suivi recommence drone
 * déjà armé (application redémarrée, page rechargée) : heure de décollage, tension de départ, compteurs, phases.
 * Heures en horloge du PC (celle des paquets), comme l'état interne du suivi.
 */
export interface FlightSnapshot {
  v: 1;
  sysid: number;
  boardUid: string | null;
  /** mise sous tension du drone (horloge du PC − temps depuis le démarrage) : même valeur = même session du drone */
  powerOnAt: number;
  /** dernier paquet du drone au moment de la sauvegarde */
  lastT: number;
  phase: PhaseId;
  live: Pick<Live, 'armedAt' | 'takeoffAt' | 'transitionAt' | 'dropAt' | 'dropEstimated' | 'landingStartAt' | 'mah0' | 'vtolMah0'
    | 'voltageStart' | 'voltageMin' | 'phases' | 'passes' | 'distanceKm' | 'lastPos' | 'maxRelAlt' | 'qrf' | 'goArounds' | 'home' | 'events'>;
}
/** écart toléré sur l'heure de mise sous tension (paquets en retard, horloge du PC) */
const RESUME_POWER_ON_TOLERANCE_MS = 15000;
const RESUME_MAX_AGE_MS = 6 * 3600e3;

const DROP_SERVO = 15;
const NOTABLE = /Transition|waypoint|PAYLOAD|VTOL|Land|ailsafe|Battery|EKF|GPS|Mission:|airspeed|Rangefinder|Throttle|Crash|Fence|Terrain/i;

interface Live {
  armedAt: number;
  startedInFlight: boolean;
  takeoffAt: number | null;
  transitionAt: number | null;
  dropAt: number | null;
  dropEstimated: boolean;
  landingStartAt: number | null;
  disarmedAt: number | null;
  mah0: number | null;
  vtolMah0: number | null;
  voltageStart: number | null;
  voltageEnd: number | null;
  voltageMin: { v: number; t: number } | null;
  phases: PhaseStat[];
  passes: WaypointPass[];
  distanceKm: number;
  lastPos: { lat: number; lon: number } | null;
  maxRelAlt: number;
  cruiseAlt: number[];
  cruiseRel: number[];
  windX: number;
  windY: number;
  windSum: number;
  windN: number;
  airSum: number;
  airN: number;
  qrf: { t: number; mode: string } | null;
  goArounds: number;
  mission: MissionItem[] | null;
  home: { lat: number; lon: number } | null;
  events: FlightEvent[];
  gaps: { t: number; seconds: number }[];
  series: Sample[];
  lastSampleT: number;
}

export interface TrackerOptions {
  /** index (base 0) des ESC des moteurs de sustentation, quand le drone n'a pas de capteur VTOL dédié */
  vtolEsc?: number[];
}

export interface TrackerCallbacks {
  /** nouveau message notable ou changement de phase (pour l'affichage en direct) */
  onEvent?: (e: FlightEvent, phase: PhaseId) => void;
  /** vol terminé (20 s après le désarmement, ou fin de fichier en vol) */
  onFlight?: (f: FlightSummary) => void;
}

export class FlightTracker {
  sysid: number | null = null;
  boardUid: string | null = null;
  firmware: string | null = null;
  mode: string | null = null;
  armed: boolean | null = null;
  phase: PhaseId = 'sol';
  clockOffsetMs: number | null = null;
  readonly flights: FlightSummary[] = [];

  // dernières valeurs reçues
  mainV: number | null = null;
  mainA: number | null = null;
  mainMah: number | null = null;
  vtolA: number[] = [];
  vtolMah: number[] = [];
  vtolSource: 'batterie' | 'esc' | null = null;
  private esc: { t: number; a: number }[] = [];
  private escMah: number[] = [];
  private vtolEsc: number[];
  relAlt: number | null = null;
  pos: { lat: number; lon: number; alt: number } | null = null;
  airspeed: number | null = null;
  groundspeed: number | null = null;
  windSpeed: number | null = null;
  windDir: number | null = null;
  heading: number | null = null;
  /**
   * Simulateur (SITL) : un message du drone le dit (« SITL »), ou la version du firmware est arrivée
   * sans l'identifiant de carte de vol que les vraies cartes envoient juste après. Rien n'est enregistré en base.
   */
  simulated = false;
  private firmwareAt: number | null = null;
  wp: number | null = null;

  private live: Live | null = null;
  /** vol gardé par l'application, repris si le suivi commence drone déjà armé dans la même session du drone */
  private resume: FlightSnapshot | null = null;
  /** état du vol figé au début d'une longue perte de télémétrie (en attendant de savoir si le drone vole encore) */
  private frozen: FlightSummary | null = null;
  private lastBootMs: number | null = null;
  /** premier paquet reçu après une coupure de télémétrie */
  private gapEndT: number | null = null;
  /** mission passée au-delà du largage sans l'avoir vu : on attend 90 s le script (porte ouverte jusqu'à ~25 s après) avant de le déduire */
  private pendingDrop: { t: number; estimate: number; seq: number } | null = null;
  private finalizeAt: number | null = null;
  /** début de la vitesse air de croisière (repli de détection de la transition) */
  private fastSince: number | null = null;
  private lastVehicleT: number | null = null;
  private mission: MissionItem[] | null = null;
  private draft: { count: number; items: Map<number, MissionItem> } | null = null;
  /** le drone demande des éléments de plan : une écriture de plan est en cours */
  private uploadSeen = false;
  /**
   * Plan écrit dans le drone sans que ses éléments soient passés dans le flux. La Mavlink Mirror de Mission Planner
   * ne recopie que ce que Mission Planner reçoit : on voit les demandes et l'accusé du drone, pas les éléments envoyés.
   * Le plan redevient connu quand Mission Planner le relit (« Read »).
   */
  missionStale = false;
  private cb: TrackerCallbacks;

  /** version du firmware reçue depuis 15 s sans identifiant de carte de vol : pas une vraie carte (simulateur probable) */
  get boardMissing(): boolean {
    return this.firmwareAt !== null && this.boardUid === null && this.lastVehicleT !== null && this.lastVehicleT - this.firmwareAt > 15000;
  }
  /** dernière mission lue (même avant l'armement : base de l'estimation WindPath) */
  get missionItems(): MissionItem[] | null { return this.mission; }
  /** heure murale (ms) d'un instant du tlog, une fois l'horloge du drone recalée */
  /** horodatage tlog (horloge du laptop GCS) du dernier paquet du drone : âge de la liaison */
  get lastPacketAt(): number | null { return this.lastVehicleT; }
  wallTime(): number | null { return this.lastVehicleT === null ? null : this.lastVehicleT + (this.clockOffsetMs ?? 0); }

  constructor(cb: TrackerCallbacks = {}, opts: TrackerOptions = {}) {
    this.cb = cb;
    this.vtolEsc = opts.vtolEsc ?? [4, 5, 6, 7];
  }

  /** vol en cours (état partiel), pour l'affichage en direct */
  current(): FlightSummary | null {
    return this.live ? this.summarize(this.live, false) : null;
  }

  push(p: TlogPacket) {
    const d = p.payload;
    // Le drone : premier HEARTBEAT d'un composant autopilote qui n'est pas une GCS (type 6) ni « invalide » (8).
    if (this.sysid === null) {
      if (p.msgId !== MSG.HEARTBEAT || p.comp !== 1) return;
      const hb = heartbeat(d);
      if (hb.type === 6 || hb.autopilot === 8) return;
      this.sysid = p.sys;
    }
    const t = p.time;

    // Mission envoyée par la GCS (ou relue depuis le drone)
    if (p.msgId === MSG.MISSION_COUNT && (p.sys === this.sysid || missionCount(d).targetSystem === this.sysid)) {
      const mc = missionCount(d);
      if (mc.missionType === 0) this.draft = { count: mc.count, items: new Map() };
      return;
    }
    if (p.msgId === MSG.MISSION_ITEM_INT && (p.sys === this.sysid || missionItemInt(d).targetSystem === this.sysid)) {
      const it = missionItemInt(d);
      if (it.missionType !== 0 || !this.draft) return;
      this.draft.items.set(it.seq, { seq: it.seq, command: it.command, frame: it.frame, params: it.params, lat: it.lat, lon: it.lon, alt: it.alt });
      if (this.draft.items.size === this.draft.count) {
        this.mission = [...this.draft.items.values()].sort((a, b) => a.seq - b.seq);
        this.draft = null;
        this.uploadSeen = false;
        if (this.missionStale) this.event(t, `Nouveau plan lu (${this.mission.length} éléments)`);
        this.missionStale = false;
        if (this.live) {
          this.live.mission = this.mission;
          this.event(t, `Mission modifiée en vol (${this.mission.length} éléments)`);
        }
      }
      return;
    }
    if ((p.msgId === MSG.MISSION_REQUEST_INT || p.msgId === MSG.MISSION_REQUEST) && p.sys === this.sysid) {
      if (missionRequest(d).missionType === 0) this.uploadSeen = true;
      return;
    }
    if (p.msgId === MSG.MISSION_ACK && p.sys === this.sysid) {
      const a = missionAck(d);
      // plan accepté par le drone alors que ses éléments ne sont pas passés dans le flux
      if (a.missionType === 0 && a.type === 0 && this.uploadSeen) {
        this.uploadSeen = false;
        this.draft = null;
        this.missionStale = true;
        this.event(t, "Nouveau plan écrit dans le drone, pas encore lu par l'application");
      }
      return;
    }
    if (p.sys !== this.sysid) return;

    // Trou de télémétrie en vol. Au-delà de 2 min, on fige l'état du vol tel qu'il était à la perte :
    // si le drone revient désarmé ou redémarré, le vol est clos sur cet état (fin non observée).
    if (this.lastVehicleT !== null && this.live && t - this.lastVehicleT > 5000) {
      this.live.gaps.push({ t: this.lastVehicleT, seconds: Math.round((t - this.lastVehicleT) / 1000) });
      this.gapEndT = t;
      if (t - this.lastVehicleT > 120000 && this.armed && this.live.disarmedAt === null) {
        this.frozen = { ...this.summarize(this.live, false), lostAt: this.lastVehicleT + (this.clockOffsetMs ?? 0) };
      }
    }
    this.lastVehicleT = t;
    if (this.frozen) {
      if (p.msgId === MSG.HEARTBEAT && p.comp === 1) {
        if (heartbeat(d).armed) this.frozen = null; // toujours en vol : on continue
        else return this.emitFrozen(t);
      } else if (p.msgId === MSG.SYSTEM_TIME && this.isReboot(systemTime(d).bootMs)) {
        return this.emitFrozen(t);
      } else return;
    }

    if (this.finalizeAt !== null && t >= this.finalizeAt) this.finalize(true);

    switch (p.msgId) {
      case MSG.HEARTBEAT: {
        if (p.comp !== 1) break;
        const hb = heartbeat(d);
        const mode = PLANE_MODES[hb.customMode] ?? `MODE ${hb.customMode}`;
        if (mode !== this.mode) {
          this.mode = mode;
          if (this.live) this.onMode(t, mode);
        }
        if (hb.armed !== this.armed) {
          const first = this.armed === null;
          this.armed = hb.armed;
          if (hb.armed) this.onArm(t, first);
          else if (this.live && !first) this.onDisarm(t);
        }
        break;
      }
      case MSG.SYSTEM_TIME: {
        const st = systemTime(d);
        if (this.isReboot(st.bootMs)) {
          // Le drone a redémarré : ses compteurs repartent de zéro.
          if (this.live) this.finalize(false);
          this.armed = null;
          this.mainMah = null;
          this.vtolMah = [];
          this.lastBootMs = st.bootMs;
        }
        // Des paquets arrivent parfois dans le désordre (deux liaisons) : on ne recule pas.
        this.lastBootMs = Math.max(this.lastBootMs ?? 0, st.bootMs);
        this.tryResume(t, st.bootMs);
        if (this.clockOffsetMs === null && st.unixMs > 1.6e12) this.clockOffsetMs = Math.round(st.unixMs - t);
        break;
      }
      case MSG.BATTERY_STATUS: {
        const b = batteryStatus(d);
        if (b.id === 0) {
          this.mainV = b.voltage;
          this.mainA = b.current;
          if (b.consumedMah >= 0) this.mainMah = b.consumedMah;
          if (this.live && b.voltage !== null) {
            if (this.armed && (!this.live.voltageMin || b.voltage < this.live.voltageMin.v)) this.live.voltageMin = { v: b.voltage, t };
            if (!this.armed && this.live.disarmedAt !== null) this.live.voltageEnd = Math.max(this.live.voltageEnd ?? 0, b.voltage);
            if (this.live.voltageStart === null) this.live.voltageStart = b.voltage;
          }
        } else {
          this.vtolSource = 'batterie';
          this.vtolA[b.id] = b.current ?? 0;
          if (b.consumedMah >= 0) this.vtolMah[b.id] = b.consumedMah;
        }
        if (this.live && this.live.mah0 === null && this.mainMah !== null) this.live.mah0 = this.mainMah;
        if (this.live && this.live.vtolMah0 === null && this.vtolMah.length) this.live.vtolMah0 = sum(this.vtolMah);
        break;
      }
      case MSG.GLOBAL_POSITION_INT: {
        const g = globalPosition(d);
        if (g.lat === 0 && g.lon === 0) break;
        this.pos = { lat: g.lat, lon: g.lon, alt: g.alt };
        this.relAlt = g.relAlt;
        this.heading = g.hdg;
        const L = this.live;
        if (!L || !this.armed) break;
        if (L.takeoffAt === null && g.relAlt > 1) this.setTakeoff(t);
        L.maxRelAlt = Math.max(L.maxRelAlt, g.relAlt);
        if (L.takeoffAt !== null) {
          if (!L.lastPos) L.lastPos = { lat: g.lat, lon: g.lon };
          const dk = haversineKm(L.lastPos, g);
          if (dk > 0.01) {
            L.distanceKm += dk;
            L.lastPos = { lat: g.lat, lon: g.lon };
          }
        }
        if (this.phase === 'croisiere' || this.phase === 'retour') {
          L.cruiseAlt.push(g.alt);
          L.cruiseRel.push(g.relAlt);
        }
        this.sample(t);
        break;
      }
      case MSG.VFR_HUD: {
        const h = vfrHud(d);
        this.airspeed = h.airspeed;
        this.groundspeed = h.groundspeed;
        const L = this.live;
        if (!L || !this.armed) break;
        // repli si « Transition done » n'arrive pas (message perdu) : vitesse air > 18 m/s depuis 30 s
        if (L.transitionAt === null && L.takeoffAt !== null && h.airspeed > 18 && this.mode === 'AUTO') {
          if (this.fastSince === null) this.fastSince = t;
          else if (t - this.fastSince > 30000) this.setTransition(this.fastSince, 'déduite : vitesse air > 18 m/s');
        } else if (h.airspeed <= 18) this.fastSince = null;
        if (this.phase === 'croisiere' || this.phase === 'retour') {
          L.airSum += h.airspeed;
          L.airN++;
        }
        break;
      }
      case MSG.WIND: {
        const w = wind(d);
        this.windSpeed = w.speed;
        this.windDir = w.direction;
        const L = this.live;
        if (L && (this.phase === 'croisiere' || this.phase === 'retour')) {
          const r = (w.direction * Math.PI) / 180;
          L.windX += w.speed * Math.sin(r);
          L.windY += w.speed * Math.cos(r);
          L.windSum += w.speed;
          L.windN++;
        }
        break;
      }
      case MSG.SERVO_OUTPUT_RAW: {
        const v = servoOutput(d, DROP_SERVO);
        if (this.live && this.armed && (this.live.dropAt === null || this.live.dropEstimated) && v > 1700 && this.live.transitionAt !== null) this.setDrop(t, t, `servo ${DROP_SERVO} = ${v} µs`);
        break;
      }
      case MSG.MISSION_CURRENT: {
        const prev = this.wp;
        this.wp = missionCurrent(d);
        const L = this.live;
        if (this.pendingDrop && L && L.dropAt === null && t - this.pendingDrop.t > 90000) {
          L.dropEstimated = true;
          this.setDrop(this.pendingDrop.estimate, t, `déduit : mission passée au-delà de l'élément ${this.pendingDrop.seq} sans message du script`);
          this.pendingDrop = null;
        }
        // seulement les avancées : un recul ponctuel vient de paquets reçus dans le désordre
        if (!L || !this.armed || prev === null || this.wp <= prev || L.transitionAt === null || !L.mission) break;
        const skipped = L.mission.filter((m) => m.seq > prev && m.seq < this.wp! && m.command === 16);
        const afterGap = this.gapEndT !== null && t - this.gapEndT < 5000;
        if (skipped.length && !afterGap) this.event(t, `Saut de mission : élément ${prev} → ${this.wp}`);
        const servo = L.mission.find(isDropCommand);
        if (!servo || L.dropAt !== null || prev > servo.seq || this.wp <= servo.seq) break;
        if (skipped.length && !afterGap) {
          // Saut par-dessus le largage commandé depuis la GCS : demi-tour avant la destination
          if (!L.qrf) L.qrf = { t, mode: `saut de mission ${prev} → ${this.wp}` };
          break;
        }
        // Largage non vu : heure estimée = maintenant − distance au point de largage / vitesse sol
        const dp = findDropPoint(L.mission);
        let at = t;
        if (dp && this.pos) at = t - ((haversineKm(dp, this.pos) * 1000) / Math.max(this.groundspeed ?? 0, 10)) * 1000;
        at = Math.max(at, L.transitionAt);
        if (afterGap) {
          L.dropEstimated = true;
          this.setDrop(at, t, `déduit : télémétrie perdue pendant le passage à l'élément ${servo.seq}, heure estimée`);
        } else this.pendingDrop = { t, estimate: at, seq: servo.seq };
        break;
      }
      case MSG.ESC_TELEMETRY_1_TO_4:
      case MSG.ESC_TELEMETRY_5_TO_8: {
        if (this.vtolSource === 'batterie') break;
        const base = p.msgId === MSG.ESC_TELEMETRY_1_TO_4 ? 0 : 4;
        escCurrents(d).forEach((a, k) => {
          const i = base + k;
          if (!this.vtolEsc.includes(i)) return;
          const prev = this.esc[i];
          // intégration trapèze ; pas d'intégration au travers d'une coupure de télémétrie
          if (prev && t > prev.t && t - prev.t < 5000) this.escMah[i] = (this.escMah[i] ?? 0) + (((a + prev.a) / 2) * (t - prev.t)) / 3600;
          this.esc[i] = { t, a };
        });
        if (this.vtolSource === null && this.esc.length) this.vtolSource = 'esc';
        if (this.vtolSource === 'esc') {
          this.vtolMah = this.escMah.map((x) => Math.round(x));
          this.vtolA = this.esc.map((e) => e?.a ?? 0);
          if (this.live && this.live.vtolMah0 === null) this.live.vtolMah0 = sum(this.vtolMah);
        }
        break;
      }
      case MSG.MISSION_ITEM_REACHED:
        this.onWaypoint(t, missionItemReached(d));
        break;
      case MSG.STATUSTEXT:
        this.onText(t, statusText(d).text);
        break;
    }
  }

  /** fin des données (fin de fichier) : clôt un vol en attente ou en cours */
  end() {
    if (this.live) this.finalize(this.live.disarmedAt !== null);
  }

  // -------------------------------------------------------------------------------------------

  private onArm(t: number, first: boolean) {
    if (this.live) this.finalize(true); // ré-armement avant la fin de l'attente : on clôt le précédent
    const inFlight = first && (this.relAlt ?? 0) > 5;
    this.live = {
      armedAt: t,
      startedInFlight: first,
      takeoffAt: null,
      transitionAt: null,
      dropAt: null,
      dropEstimated: false,
      landingStartAt: null,
      disarmedAt: null,
      mah0: this.mainMah,
      vtolMah0: this.vtolMah.length ? sum(this.vtolMah) : null,
      voltageStart: first ? null : this.mainV,
      voltageEnd: null,
      voltageMin: null,
      phases: [],
      passes: [],
      distanceKm: 0,
      lastPos: null,
      maxRelAlt: 0,
      cruiseAlt: [],
      cruiseRel: [],
      windX: 0,
      windY: 0,
      windSum: 0,
      windN: 0,
      airSum: 0,
      airN: 0,
      qrf: null,
      goArounds: 0,
      mission: this.mission,
      home: this.pos ? { lat: this.pos.lat, lon: this.pos.lon } : null,
      events: [],
      gaps: [],
      series: [],
      lastSampleT: 0,
    };
    this.phase = 'sol';
    this.fastSince = null;
    this.event(t, first ? 'Suivi commencé drone déjà armé' : 'Armement');
    if (inFlight) this.setTakeoff(t);
  }

  private onDisarm(t: number) {
    const L = this.live!;
    this.closePhase(t);
    L.disarmedAt = t;
    this.setPhase(t, 'pose');
    this.event(t, 'Désarmement');
    this.finalizeAt = t + 20000;
  }

  private onMode(t: number, mode: string) {
    const L = this.live!;
    if (!this.armed) return;
    this.event(t, `Mode ${mode}`);
    const airborne = L.takeoffAt !== null && (this.relAlt ?? 0) > 5;
    if (airborne && (mode === 'RTL' || mode === 'QRTL') && !L.qrf && L.dropAt === null) L.qrf = { t, mode };
    if (airborne && L.transitionAt !== null && L.landingStartAt === null && /^Q|LOITER_ALT_QLAND/.test(mode)) this.setLandingStart(t, `mode ${mode}`);
  }

  private onText(t: number, text: string) {
    const uid = /^(?:CubeOrange\S*|CubeBlack|Pixhawk\S*)\s+([0-9A-F]{8}(?: [0-9A-F]{8}){2})$/.exec(text);
    if (uid) this.boardUid = uid[1];
    const fw = /^(ArduPlane V\S+)/.exec(text);
    if (fw) { this.firmware = fw[1]; this.firmwareAt ??= t; }
    if (/\bSITL\b/i.test(text)) this.simulated = true;
    const L = this.live;
    if (!L) return;
    if (NOTABLE.test(text) && !text.startsWith('PreArm')) this.event(t, text);
    if (!this.armed) return;
    if (text.startsWith('Transition done') && L.transitionAt === null) this.setTransition(t, text);
    else if (text.startsWith('Transition done') && this.phase === 'atterrissage') {
      L.goArounds++;
      L.landingStartAt = null;
      this.event(t, 'Remise des gaz : nouvelle transition pendant l\'atterrissage');
      this.setPhase(t, L.dropAt !== null ? 'retour' : 'croisiere');
    }
    if (text.startsWith('PAYLOAD: Trigger released') && (L.dropAt === null || L.dropEstimated)) this.setDrop(t, t, text);
    if ((text.startsWith('VTOL airbrake') || /^Mission: \d+ VTOLLand/.test(text)) && L.landingStartAt === null && L.transitionAt !== null) this.setLandingStart(t, text);
    const wp = /^(?:Reached|Passed) waypoint #(\d+)/.exec(text);
    if (wp) this.onWaypoint(t, Number(wp[1]));
  }

  private onWaypoint(t: number, seq: number) {
    const L = this.live;
    if (!L || !this.armed || L.passes.some((p) => p.seq === seq)) return;
    L.passes.push({ seq, t, mah: this.mahSince(L), vtolMah: this.vtolMahSince(L), v: this.mainV, distKm: L.distanceKm });
  }

  private setTakeoff(t: number) {
    this.live!.takeoffAt = t;
    this.setPhase(t, 'decollage');
  }
  private setTransition(t: number, why: string) {
    this.live!.transitionAt = t;
    this.event(t, `Fin de transition (${why})`);
    this.setPhase(t, 'croisiere');
  }
  /** dropAt : heure du largage (estimée si non vu) ; now : heure de la détection (changement de phase) */
  private setDrop(dropAt: number, now: number, why: string) {
    this.pendingDrop = null;
    if (this.live!.dropAt !== null && !why.startsWith('déduit')) this.live!.dropEstimated = false; // le vrai signal corrige l'estimation
    this.live!.dropAt = dropAt;
    this.event(dropAt, `Largage (${why})`);
    if (this.phase === 'croisiere') this.setPhase(now, 'retour');
  }

  /** état du vol en cours à garder (null hors vol, ou suivi commencé en vol sans reprise) */
  snapshot(): FlightSnapshot | null {
    const L = this.live;
    if (!L || !this.armed || L.startedInFlight || L.takeoffAt === null || this.sysid === null || this.lastBootMs === null || this.lastVehicleT === null) return null;
    return {
      v: 1, sysid: this.sysid, boardUid: this.boardUid, powerOnAt: this.lastVehicleT - this.lastBootMs, lastT: this.lastVehicleT, phase: this.phase,
      live: structuredClone({
        armedAt: L.armedAt, takeoffAt: L.takeoffAt, transitionAt: L.transitionAt, dropAt: L.dropAt, dropEstimated: L.dropEstimated,
        landingStartAt: L.landingStartAt, mah0: L.mah0, vtolMah0: L.vtolMah0, voltageStart: L.voltageStart, voltageMin: L.voltageMin,
        phases: L.phases, passes: L.passes, distanceKm: L.distanceKm, lastPos: L.lastPos, maxRelAlt: L.maxRelAlt, qrf: L.qrf, goArounds: L.goArounds,
        home: L.home, events: L.events.slice(-100),
      }),
    };
  }

  /** propose un vol gardé : repris dès que le suivi commence drone armé dans la même session du drone */
  offerResume(s: FlightSnapshot | null) {
    this.resume = s && s.v === 1 ? s : null;
  }

  private tryResume(t: number, bootMs: number) {
    const s = this.resume, L = this.live;
    if (!s || !L || !L.startedInFlight || this.sysid !== s.sysid) return;
    if (s.boardUid && this.boardUid && s.boardUid !== this.boardUid) return;
    if (t - s.lastT > RESUME_MAX_AGE_MS || Math.abs(t - bootMs - s.powerOnAt) > RESUME_POWER_ON_TOLERANCE_MS) {
      this.resume = null;
      return;
    }
    this.resume = null;
    const k = s.live;
    const restartAt = L.armedAt;
    // mAh déjà comptés depuis le début de ce suivi : rebasés sur le compteur à l'armement d'origine
    const dMah = L.mah0 !== null && k.mah0 !== null ? L.mah0 - k.mah0 : 0;
    const dVtol = L.vtolMah0 !== null && k.vtolMah0 !== null ? L.vtolMah0 - k.vtolMah0 : 0;
    for (const x of L.series) { x.mah += dMah; x.vtolMah += dVtol; }
    for (const x of L.passes) { x.mah += dMah; x.vtolMah += dVtol; }
    const passes = [...k.passes, ...L.passes.filter((p) => !k.passes.some((q) => q.seq === p.seq))];
    // distance pendant l'arrêt : ligne droite entre la dernière position gardée et la première après la reprise
    const firstPos = L.series.find((x) => x.lat !== null && x.lon !== null);
    const bridge = k.lastPos && firstPos ? haversineKm(k.lastPos, { lat: firstPos.lat!, lon: firstPos.lon! }) : 0;
    const vMin = [k.voltageMin, L.voltageMin].filter((x): x is { v: number; t: number } => !!x).sort((a, b) => a.v - b.v)[0] ?? null;
    Object.assign(L, {
      armedAt: k.armedAt, startedInFlight: false, takeoffAt: k.takeoffAt, transitionAt: k.transitionAt ?? L.transitionAt,
      dropAt: k.dropAt ?? L.dropAt, dropEstimated: k.dropAt !== null ? k.dropEstimated : L.dropEstimated,
      landingStartAt: k.landingStartAt ?? L.landingStartAt, mah0: k.mah0 ?? L.mah0, vtolMah0: k.vtolMah0 ?? L.vtolMah0,
      voltageStart: k.voltageStart, voltageMin: vMin, phases: k.phases, passes, distanceKm: k.distanceKm + bridge + L.distanceKm,
      maxRelAlt: Math.max(k.maxRelAlt, L.maxRelAlt), qrf: k.qrf ?? L.qrf, goArounds: k.goArounds + L.goArounds,
      home: k.home ?? L.home, events: [...k.events, ...L.events],
    });
    // le suivi ne connaît pas les phases pendant l'arrêt : on garde celle d'avant, les messages suivants la mettent à jour
    this.phase = s.phase;
    // arrêt du suivi : signalé comme une coupure de télémétrie (valeurs interpolées sur cette période)
    if (restartAt - s.lastT > 5000) L.gaps.push({ t: s.lastT, seconds: Math.round((restartAt - s.lastT) / 1000) });
    this.event(t, `Vol repris après redémarrage du suivi (décollage ${new Date((k.takeoffAt ?? k.armedAt) + (this.clockOffsetMs ?? 0) + 3 * 3600e3).toISOString().slice(11, 19)})`);
  }

  /** vrai redémarrage du drone : compteur depuis le démarrage revenu près de zéro (pas un paquet en retard) */
  private isReboot(bootMs: number) {
    return this.lastBootMs !== null && bootMs < 300000 && this.lastBootMs - bootMs > 60000;
  }

  private emitFrozen(t: number) {
    const f = this.frozen!;
    this.frozen = null;
    this.live = null;
    this.pendingDrop = null;
    this.finalizeAt = null;
    this.phase = 'sol';
    this.armed = null;
    f.events.push({ t: t + (this.clockOffsetMs ?? 0), text: 'Télémétrie retrouvée drone désarmé ou redémarré : fin du vol non observée' });
    this.flights.push(f);
    this.cb.onFlight?.(f);
  }
  private setLandingStart(t: number, why: string) {
    this.live!.landingStartAt = t;
    this.event(t, `Début d'atterrissage (${why})`);
    this.setPhase(t, 'atterrissage');
  }

  private setPhase(t: number, id: PhaseId) {
    if (id === this.phase) return;
    this.closePhase(t);
    this.phase = id;
    const L = this.live;
    if (L && id !== 'pose' && id !== 'sol') {
      L.phases.push({ id, start: t, end: t, mah: this.mahSince(L), vtolMah: this.vtolMahSince(L), vStart: this.mainV, vEnd: null, open: true });
    }
    this.cb.onEvent?.({ t, text: `Phase : ${PHASE_LABELS[id]}` }, id);
  }

  private closePhase(t: number) {
    const L = this.live;
    const ph = L?.phases[L.phases.length - 1];
    if (!L || !ph || !ph.open) return;
    ph.open = false;
    ph.end = t;
    ph.mah = this.mahSince(L) - ph.mah;
    ph.vtolMah = this.vtolMahSince(L) - ph.vtolMah;
    ph.vEnd = this.mainV;
  }

  private mahSince(L: Live) {
    return this.mainMah !== null && L.mah0 !== null ? this.mainMah - L.mah0 : 0;
  }
  private vtolMahSince(L: Live) {
    return this.vtolMah.length && L.vtolMah0 !== null ? sum(this.vtolMah) - L.vtolMah0 : 0;
  }

  private sample(t: number) {
    const L = this.live!;
    if (t - L.lastSampleT < 1000) return;
    L.lastSampleT = t;
    L.series.push({
      t,
      v: this.mainV,
      a: this.mainA,
      mah: this.mahSince(L),
      vtolA: this.vtolA.length ? sum(this.vtolA) : null,
      vtolMah: this.vtolMahSince(L),
      relAlt: this.relAlt,
      lat: this.pos?.lat ?? null,
      lon: this.pos?.lon ?? null,
      airspeed: this.airspeed,
      groundspeed: this.groundspeed,
      windSpeed: this.windSpeed,
      windDir: this.windDir,
      wp: this.wp,
      phase: this.phase,
    });
  }

  private event(t: number, text: string) {
    const e = { t, text };
    this.live?.events.push(e);
    this.cb.onEvent?.(e, this.phase);
  }

  private finalize(complete: boolean) {
    const L = this.live;
    if (!L) return;
    if (!complete) this.closePhase(this.lastVehicleT ?? L.armedAt);
    const f = this.summarize(L, complete);
    this.live = null;
    this.pendingDrop = null;
    this.finalizeAt = null;
    this.phase = 'sol';
    this.flights.push(f);
    this.cb.onFlight?.(f);
  }

  private summarize(L: Live, complete: boolean): FlightSummary {
    const off = this.clockOffsetMs ?? 0;
    const T = (t: number | null) => (t === null ? null : t + off);
    const mission = L.mission;
    const dropPoint = mission ? findDropPoint(mission) : null;
    return {
      vehicle: { sysid: this.sysid ?? 0, boardUid: this.boardUid, firmware: this.firmware },
      clockOffsetMs: this.clockOffsetMs,
      armedAt: L.armedAt + off,
      takeoffAt: T(L.takeoffAt),
      transitionAt: T(L.transitionAt),
      dropAt: T(L.dropAt),
      landingStartAt: T(L.landingStartAt),
      disarmedAt: T(L.disarmedAt),
      complete,
      lostAt: null,
      dropEstimated: L.dropEstimated,
      startedInFlight: L.startedInFlight,
      neverAirborne: L.takeoffAt === null,
      voltageStart: L.voltageStart,
      voltageEnd: L.voltageEnd,
      voltageMin: L.voltageMin && { v: L.voltageMin.v, t: L.voltageMin.t + off },
      mah: this.mahSince(L),
      mahCounter: this.mainMah,
      vtolMah: this.vtolMahSince(L),
      phases: L.phases.map((p) =>
        p.open
          ? { ...p, start: p.start + off, end: (this.lastVehicleT ?? p.start) + off, mah: this.mahSince(L) - p.mah, vtolMah: this.vtolMahSince(L) - p.vtolMah, vEnd: this.mainV }
          : { ...p, start: p.start + off, end: p.end + off },
      ),
      passes: L.passes.map((p) => ({ ...p, t: p.t + off })),
      distanceKm: L.distanceKm,
      maxRelAlt: L.maxRelAlt,
      cruiseAltAmsl: median(L.cruiseAlt),
      cruiseRelAlt: median(L.cruiseRel),
      avgWindMs: L.windN ? L.windSum / L.windN : null,
      windDirDeg: L.windN ? (((Math.atan2(L.windX, L.windY) * 180) / Math.PI) + 360) % 360 : null,
      avgAirspeed: L.airN ? L.airSum / L.airN : null,
      vtolSource: this.vtolSource,
      goArounds: L.goArounds,
      qrf: L.qrf && { t: L.qrf.t + off, mode: L.qrf.mode },
      mission,
      dropPoint,
      home: L.home,
      events: L.events.map((e) => ({ ...e, t: e.t + off })),
      gaps: L.gaps.map((g) => ({ ...g, t: g.t + off })),
      series: L.series.map((s) => ({ ...s, t: s.t + off })),
    };
  }
}

const isDropCommand = (m: MissionItem) => m.command === 183 && Math.round(m.params[0]) === DROP_SERVO && m.params[1] > 1700;

/** point de navigation qui précède le DO_SET_SERVO 15 (largage) dans la mission */
export function findDropPoint(mission: MissionItem[]): { lat: number; lon: number; seq: number } | null {
  const servo = mission.findIndex(isDropCommand);
  for (let i = servo - 1; i >= 0; i--) {
    const m = mission[i];
    if (m.command === 16 && (m.lat !== 0 || m.lon !== 0)) return { lat: m.lat, lon: m.lon, seq: m.seq };
  }
  return null;
}

function sum(a: number[]) {
  let s = 0;
  for (const x of a) if (x !== undefined) s += x;
  return s;
}

function median(a: number[]): number | null {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

export function haversineKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
