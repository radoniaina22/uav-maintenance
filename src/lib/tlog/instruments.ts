// État instantané des instruments analogiques (onglet « Instruments » de Pilotage).
// Le suivi de vol (FlightTracker) échantillonne à 1 Hz ; ici on garde la dernière valeur de chaque message, avec
// son heure de réception (horloge des paquets, ms), pour que les aiguilles suivent la télémétrie au plus près.
// Fréquences mesurées sur les tlogs du MAL3 (flux de Mission Planner) : ATTITUDE et VFR_HUD 4 Hz, le reste 2 Hz,
// NAV_CONTROLLER_OUTPUT seulement en vol avion. Les aiguilles interpolent entre deux paquets (voir analog/engine.ts).
import {
  MSG, attitude, batteryStatus, escCurrents, globalPosition, gpsRaw, navController, paramValue, rawImu, scaledPressure, vfrHud, wind,
} from './mavlink.ts';
import type { TlogPacket } from './mavlink.ts';

export interface Stamped { t: number }

/** paramètres du drone utilisés par les cadrans (relus par Mission Planner à la connexion) */
export interface AnalogParams {
  airspeedMin: number;
  airspeedCruise: number;
  airspeedMax: number;
}

/** valeurs du Tango 4 (paramètres lus dans les tlogs du MAL3, 2026-11 / 12) : repli tant que le drone ne les a pas envoyés */
export const DEFAULT_PARAMS: AnalogParams = { airspeedMin: 23, airspeedCruise: 24, airspeedMax: 30 };

const PARAMS_KEY = 'uav.gcs.params';

function readCache(): Record<string, Partial<AnalogParams>> {
  try { return JSON.parse(localStorage.getItem(PARAMS_KEY) ?? '{}'); } catch { return {}; }
}

export class InstrumentFeed {
  att: (ReturnType<typeof attitude> & Stamped) | null = null;
  hud: (ReturnType<typeof vfrHud> & Stamped) | null = null;
  pos: (ReturnType<typeof globalPosition> & Stamped) | null = null;
  nav: (ReturnType<typeof navController> & Stamped) | null = null;
  gps: (ReturnType<typeof gpsRaw> & Stamped) | null = null;
  imu: (ReturnType<typeof rawImu> & Stamped) | null = null;
  baro: { pressAbs: number; t: number } | null = null;
  wind: { direction: number; speed: number; t: number } | null = null;
  main: { v: number | null; a: number | null; t: number } | null = null;
  /** courant des moteurs VTOL (A) : capteurs dédiés (MAL3) sinon ESC 5-8 (MAL2.2) */
  vtol: { a: number; t: number } | null = null;
  private vtolSensors: number[] = [];
  private lastBootMs = -1;
  private sysid: number | null = null;
  private params: Partial<AnalogParams> = {};

  /** paramètres du drone : reçus pendant cette session, sinon mémorisés sur ce poste, sinon valeurs du Tango 4 */
  get airspeed(): AnalogParams {
    return { ...DEFAULT_PARAMS, ...this.params };
  }

  /** à appeler pour chaque paquet, avec le drone suivi (sysid du FlightTracker) */
  push(p: TlogPacket, sysid: number | null) {
    if (sysid === null || p.sys !== sysid || p.comp !== 1) return;
    if (sysid !== this.sysid) {
      this.sysid = sysid;
      this.params = readCache()[String(sysid)] ?? {};
    }
    const d = p.payload;
    const t = p.time;
    switch (p.msgId) {
      case MSG.ATTITUDE: {
        const a = attitude(d);
        // deux liaisons : le même paquet arrive deux fois, parfois dans le désordre. On garde le plus récent selon
        // l'horloge du drone (un redémarrage la ramène près de zéro : accepté).
        if (a.bootMs <= this.lastBootMs && a.bootMs > this.lastBootMs - 10000) break;
        this.lastBootMs = a.bootMs;
        this.att = { ...a, t };
        break;
      }
      case MSG.VFR_HUD: this.hud = { ...vfrHud(d), t }; break;
      case MSG.GLOBAL_POSITION_INT: {
        const g = globalPosition(d);
        if (g.lat !== 0 || g.lon !== 0) this.pos = { ...g, t };
        break;
      }
      case MSG.NAV_CONTROLLER_OUTPUT: this.nav = { ...navController(d), t }; break;
      case MSG.GPS_RAW_INT: this.gps = { ...gpsRaw(d), t }; break;
      case MSG.RAW_IMU: this.imu = { ...rawImu(d), t }; break;
      case MSG.SCALED_PRESSURE: this.baro = { pressAbs: scaledPressure(d).pressAbs, t }; break;
      case MSG.WIND: this.wind = { ...wind(d), t }; break;
      case MSG.BATTERY_STATUS: {
        const b = batteryStatus(d);
        if (b.id === 0) this.main = { v: b.voltage, a: b.current, t };
        else {
          this.vtolSensors[b.id] = b.current ?? 0;
          this.vtol = { a: this.vtolSensors.reduce((s, x) => s + (x ?? 0), 0), t };
        }
        break;
      }
      case MSG.ESC_TELEMETRY_5_TO_8: {
        if (this.vtolSensors.length) break; // capteurs dédiés prioritaires
        this.vtol = { a: escCurrents(d).reduce((s, x) => s + x, 0), t };
        break;
      }
      case MSG.PARAM_VALUE: {
        const pv = paramValue(d);
        const key = PARAM_MAP[pv.id];
        if (!key || !Number.isFinite(pv.value) || pv.value <= 0) break;
        const v = pv.id === 'TRIM_ARSPD_CM' ? pv.value / 100 : pv.value;
        if (this.params[key] === v) break;
        this.params[key] = v;
        const cache = readCache();
        cache[String(sysid)] = { ...cache[String(sysid)], [key]: v };
        try { localStorage.setItem(PARAMS_KEY, JSON.stringify(cache)); } catch { /* stockage indisponible */ }
        break;
      }
    }
  }
}

/** noms ArduPlane 4.5 (AIRSPEED_*) et anciens noms (ARSPD_FBW_*, TRIM_ARSPD_CM en cm/s) */
const PARAM_MAP: Record<string, keyof AnalogParams> = {
  AIRSPEED_MIN: 'airspeedMin',
  ARSPD_FBW_MIN: 'airspeedMin',
  AIRSPEED_CRUISE: 'airspeedCruise',
  TRIM_ARSPD_CM: 'airspeedCruise',
  AIRSPEED_MAX: 'airspeedMax',
  ARSPD_FBW_MAX: 'airspeedMax',
};

/** QNH (hPa) déduit de la pression statique et de l'altitude AMSL (atmosphère standard) */
export const qnhFrom = (pressHpa: number, altAmsl: number) => pressHpa / Math.pow(1 - 2.25577e-5 * altAmsl, 5.25588);
