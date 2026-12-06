// Lecture des fichiers .tlog de Mission Planner.
// Format : suite de blocs [horodatage 8 octets big-endian, µs depuis 1970 (horloge du PC GCS)][paquet MAVLink v1 ou v2].
// Le lecteur est incrémental : on lui pousse des morceaux de fichier (fichier qui grossit pendant le vol),
// il rend les paquets complets et garde le reste pour l'appel suivant.
// Compatible navigateur et Node (Uint8Array / DataView, pas de Buffer).

export interface TlogPacket {
  /** ms depuis 1970, horloge du PC GCS au moment de la réception */
  time: number;
  sys: number;
  comp: number;
  msgId: number;
  /** charge utile complétée par des zéros (MAVLink v2 tronque les zéros finaux) */
  payload: DataView;
}

// CRC_EXTRA des messages décodés : un paquet dont le CRC est faux est ignoré (et la lecture se resynchronise).
const CRC_EXTRA: Record<number, number> = {
  0: 50, // HEARTBEAT
  1: 124, // SYS_STATUS
  2: 137, // SYSTEM_TIME
  22: 220, // PARAM_VALUE
  24: 24, // GPS_RAW_INT
  27: 144, // RAW_IMU
  29: 115, // SCALED_PRESSURE
  30: 39, // ATTITUDE
  33: 104, // GLOBAL_POSITION_INT
  36: 222, // SERVO_OUTPUT_RAW
  40: 230, // MISSION_REQUEST
  42: 28, // MISSION_CURRENT
  44: 221, // MISSION_COUNT
  46: 11, // MISSION_ITEM_REACHED
  47: 153, // MISSION_ACK
  51: 196, // MISSION_REQUEST_INT
  62: 183, // NAV_CONTROLLER_OUTPUT
  73: 38, // MISSION_ITEM_INT
  74: 20, // VFR_HUD
  147: 154, // BATTERY_STATUS
  168: 1, // WIND (ardupilotmega)
  193: 71, // EKF_STATUS_REPORT (ardupilotmega)
  241: 90, // VIBRATION
  253: 83, // STATUSTEXT
  11030: 144, // ESC_TELEMETRY_1_TO_4
  11031: 133, // ESC_TELEMETRY_5_TO_8
};

export const MSG = {
  HEARTBEAT: 0,
  SYS_STATUS: 1,
  SYSTEM_TIME: 2,
  PARAM_VALUE: 22,
  GPS_RAW_INT: 24,
  RAW_IMU: 27,
  SCALED_PRESSURE: 29,
  ATTITUDE: 30,
  GLOBAL_POSITION_INT: 33,
  SERVO_OUTPUT_RAW: 36,
  MISSION_REQUEST: 40,
  MISSION_CURRENT: 42,
  MISSION_COUNT: 44,
  MISSION_ITEM_REACHED: 46,
  MISSION_ACK: 47,
  MISSION_REQUEST_INT: 51,
  NAV_CONTROLLER_OUTPUT: 62,
  MISSION_ITEM_INT: 73,
  VFR_HUD: 74,
  BATTERY_STATUS: 147,
  WIND: 168,
  EKF_STATUS_REPORT: 193,
  VIBRATION: 241,
  STATUSTEXT: 253,
  ESC_TELEMETRY_1_TO_4: 11030,
  ESC_TELEMETRY_5_TO_8: 11031,
} as const;

function crcX25(bytes: Uint8Array, start: number, end: number, extra: number): number {
  let crc = 0xffff;
  const step = (b: number) => {
    let tmp = (b ^ crc) & 0xff;
    tmp = (tmp ^ (tmp << 4)) & 0xff;
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
  };
  for (let i = start; i < end; i++) step(bytes[i]);
  step(extra);
  return crc;
}

// Horodatages plausibles : 2015 → 2100 (en µs), pour se resynchroniser après un octet parasite.
const MIN_US = 1.42e15;
const MAX_US = 4.1e15;

export class TlogReader {
  private buf: Uint8Array = new Uint8Array(0);
  /** octets sautés pour se resynchroniser */
  skipped = 0;
  /** paquets rejetés sur CRC */
  badCrc = 0;

  push(chunk: Uint8Array): TlogPacket[] {
    if (this.buf.length === 0) this.buf = chunk;
    else {
      const b = new Uint8Array(this.buf.length + chunk.length);
      b.set(this.buf, 0);
      b.set(chunk, this.buf.length);
      this.buf = b;
    }
    const b = this.buf;
    const out: TlogPacket[] = [];
    let i = 0;
    while (i + 9 <= b.length) {
      const magic = b[i + 8];
      const usFull = readU32BE(b, i) * 2 ** 32 + readU32BE(b, i + 4);
      if ((magic !== 0xfe && magic !== 0xfd) || usFull < MIN_US || usFull > MAX_US) {
        i++;
        this.skipped++;
        continue;
      }
      const p = i + 8;
      const hdr = magic === 0xfe ? 6 : 10;
      if (p + hdr > b.length) break;
      const len = b[p + 1];
      const sig = magic === 0xfd && b[p + 2] & 1 ? 13 : 0;
      const total = hdr + len + 2 + sig;
      if (p + total > b.length) break;
      let sys: number, comp: number, msgId: number;
      if (magic === 0xfe) {
        sys = b[p + 3];
        comp = b[p + 4];
        msgId = b[p + 5];
      } else {
        sys = b[p + 5];
        comp = b[p + 6];
        msgId = b[p + 7] | (b[p + 8] << 8) | (b[p + 9] << 16);
      }
      const extra = CRC_EXTRA[msgId];
      if (extra !== undefined) {
        const crc = crcX25(b, p + 1, p + hdr + len, extra);
        const got = b[p + hdr + len] | (b[p + hdr + len + 1] << 8);
        if (crc !== got) {
          this.badCrc++;
          i++;
          continue;
        }
        const pl = new Uint8Array(256);
        pl.set(b.subarray(p + hdr, p + hdr + len));
        out.push({ time: usFull / 1000, sys, comp, msgId, payload: new DataView(pl.buffer) });
      }
      // Les messages non décodés sont sautés sans contrôle.
      i = p + total;
    }
    this.buf = b.slice(i);
    return out;
  }
}

function readU32BE(b: Uint8Array, i: number): number {
  return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
}

// ---------------------------------------------------------------------------------------------
// Décodage des messages utiles (ordre des champs MAVLink : tri par taille décroissante)

export interface Heartbeat { customMode: number; type: number; autopilot: number; baseMode: number; armed: boolean }
export const heartbeat = (d: DataView): Heartbeat => ({
  customMode: d.getUint32(0, true),
  type: d.getUint8(4),
  autopilot: d.getUint8(5),
  baseMode: d.getUint8(6),
  armed: (d.getUint8(6) & 0x80) !== 0,
});

/** SYSTEM_TIME : heure GPS du drone (µs depuis 1970, 0 sans GPS) */
export const systemTime = (d: DataView) => ({
  unixMs: (d.getUint32(4, true) * 2 ** 32 + d.getUint32(0, true)) / 1000,
  bootMs: d.getUint32(8, true),
});

export const globalPosition = (d: DataView) => ({
  lat: d.getInt32(4, true) / 1e7,
  lon: d.getInt32(8, true) / 1e7,
  /** altitude AMSL (m) */
  alt: d.getInt32(12, true) / 1000,
  /** altitude au-dessus du point de départ (m) */
  relAlt: d.getInt32(16, true) / 1000,
  /** cap (°), null si inconnu */
  hdg: d.getUint16(26, true) === 0xffff ? null : d.getUint16(26, true) / 100,
});

/** SERVO_OUTPUT_RAW : sortie n (1-16) en µs ; 9-16 sont des extensions (0 si absentes) */
export const servoOutput = (d: DataView, n: number) => (n <= 8 ? d.getUint16(4 + (n - 1) * 2, true) : d.getUint16(21 + (n - 9) * 2, true));

export const missionCurrent = (d: DataView) => d.getUint16(0, true);
export const missionItemReached = (d: DataView) => d.getUint16(0, true);
export const missionCount = (d: DataView) => ({ count: d.getUint16(0, true), targetSystem: d.getUint8(2), missionType: d.getUint8(4) });
/** MISSION_REQUEST / MISSION_REQUEST_INT (même disposition) : le drone demande un élément pendant l'écriture d'un plan */
export const missionRequest = (d: DataView) => ({ seq: d.getUint16(0, true), targetSystem: d.getUint8(2), missionType: d.getUint8(4) });
/** MISSION_ACK : type 0 = accepté */
export const missionAck = (d: DataView) => ({ targetSystem: d.getUint8(0), type: d.getUint8(2), missionType: d.getUint8(3) });

export interface MissionItem {
  seq: number;
  command: number;
  frame: number;
  params: [number, number, number, number];
  lat: number;
  lon: number;
  alt: number;
}
export const missionItemInt = (d: DataView): MissionItem & { targetSystem: number; missionType: number } => ({
  params: [d.getFloat32(0, true), d.getFloat32(4, true), d.getFloat32(8, true), d.getFloat32(12, true)],
  lat: d.getInt32(16, true) / 1e7,
  lon: d.getInt32(20, true) / 1e7,
  alt: d.getFloat32(24, true),
  seq: d.getUint16(28, true),
  command: d.getUint16(30, true),
  targetSystem: d.getUint8(32),
  frame: d.getUint8(34),
  missionType: d.getUint8(37),
});

export const vfrHud = (d: DataView) => ({
  airspeed: d.getFloat32(0, true),
  groundspeed: d.getFloat32(4, true),
  /** altitude AMSL (m) */
  alt: d.getFloat32(8, true),
  climb: d.getFloat32(12, true),
  /** cap (°, 0-359) */
  heading: d.getInt16(16, true),
  /** gaz (%) */
  throttle: d.getUint16(18, true),
});

/** ATTITUDE : angles (rad) et vitesses angulaires (rad/s), repère avion ; bootMs = horloge du drone */
export const attitude = (d: DataView) => ({
  bootMs: d.getUint32(0, true),
  roll: d.getFloat32(4, true),
  pitch: d.getFloat32(8, true),
  yaw: d.getFloat32(12, true),
  rollRate: d.getFloat32(16, true),
  pitchRate: d.getFloat32(20, true),
  yawRate: d.getFloat32(24, true),
});

/** NAV_CONTROLLER_OUTPUT : consignes du pilote automatique (avion) */
export const navController = (d: DataView) => ({
  /** inclinaison et assiette demandées (°) */
  navRoll: d.getFloat32(0, true),
  navPitch: d.getFloat32(4, true),
  /** altitude visée − altitude (m) */
  altError: d.getFloat32(8, true),
  /** vitesse air visée − vitesse air (m/s) ; ArduPlane l'envoie ×100 (« incorrect units », PR#7933) */
  aspdError: d.getFloat32(12, true) / 100,
  xtrackError: d.getFloat32(16, true),
  /** cap demandé et relèvement du point visé (°) */
  navBearing: d.getInt16(20, true),
  targetBearing: d.getInt16(22, true),
  /** distance au point visé (m) */
  wpDist: d.getUint16(24, true),
});

/** GPS_RAW_INT : type de fix (3 = 3D) et satellites */
export const gpsRaw = (d: DataView) => ({
  eph: d.getUint16(20, true),
  fixType: d.getUint8(28),
  satellites: d.getUint8(29),
});

/** RAW_IMU (ArduPilot : accélérations en milli-g, repère avion avant / droite / bas) */
export const rawImu = (d: DataView) => ({ ax: d.getInt16(8, true), ay: d.getInt16(10, true), az: d.getInt16(12, true) });

/** SCALED_PRESSURE : pression statique (hPa) */
export const scaledPressure = (d: DataView) => ({ bootMs: d.getUint32(0, true), pressAbs: d.getFloat32(4, true) });

/** PARAM_VALUE : nom (16 caractères au plus) et valeur */
export const paramValue = (d: DataView) => {
  let id = '';
  for (let i = 8; i < 24; i++) {
    const c = d.getUint8(i);
    if (c === 0) break;
    id += String.fromCharCode(c);
  }
  return { id, value: d.getFloat32(0, true) };
};

export const batteryStatus = (d: DataView) => {
  const v0 = d.getUint16(10, true);
  return {
    id: d.getUint8(32),
    /** mAh consommés depuis le démarrage du drone (-1 si inconnu) */
    consumedMah: d.getInt32(0, true),
    /** tension (V), null si inconnue */
    voltage: v0 === 0xffff ? null : v0 / 1000,
    /** courant (A), null si inconnu */
    current: d.getInt16(30, true) === -1 ? null : d.getInt16(30, true) / 100,
  };
};

/** WIND (ArduPilot) : direction d'où vient le vent (°) et vitesse (m/s) */
export const wind = (d: DataView) => ({ direction: d.getFloat32(0, true), speed: d.getFloat32(4, true) });

/** VIBRATION : niveau de vibration (m/s², filtré par ArduPilot) par axe et compteurs de saturation des 3 accéléromètres */
export const vibration = (d: DataView) => ({
  x: d.getFloat32(8, true),
  y: d.getFloat32(12, true),
  z: d.getFloat32(16, true),
  clipping: d.getUint32(20, true) + d.getUint32(24, true) + d.getUint32(28, true),
});

/** EKF_STATUS_REPORT : variances normalisées de l'estimateur (1 = limite d'innovation ; failsafe ArduPilot à 0,8) */
export const ekfStatus = (d: DataView) => ({
  velocity: d.getFloat32(0, true),
  posHoriz: d.getFloat32(4, true),
  posVert: d.getFloat32(8, true),
  compass: d.getFloat32(12, true),
  flags: d.getUint16(20, true),
});

/** ESC_TELEMETRY_x_TO_y : par ESC du message, tension (V), courant (A), régime (tr/min), température (°C, 0 = inconnue) */
export const escTelemetry = (d: DataView) => [0, 1, 2, 3].map((k) => ({
  voltage: d.getUint16(2 * k, true) / 100,
  current: d.getUint16(8 + 2 * k, true) / 100,
  rpm: d.getUint16(24 + 2 * k, true),
  temp: d.getUint8(40 + k),
}));

/** ESC_TELEMETRY_x_TO_y : courant instantané (A) des 4 ESC du message (pas de compteur mAh sur nos ESC) */
export const escCurrents = (d: DataView) => [0, 1, 2, 3].map((k) => d.getUint16(8 + 2 * k, true) / 100);

export const statusText = (d: DataView) => {
  let s = '';
  for (let i = 1; i < 51; i++) {
    const c = d.getUint8(i);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return { severity: d.getUint8(0), text: s };
};

/** Modes ArduPlane (HEARTBEAT.custom_mode) */
export const PLANE_MODES: Record<number, string> = {
  0: 'MANUAL', 1: 'CIRCLE', 2: 'STABILIZE', 3: 'TRAINING', 4: 'ACRO', 5: 'FBWA', 6: 'FBWB', 7: 'CRUISE',
  8: 'AUTOTUNE', 10: 'AUTO', 11: 'RTL', 12: 'LOITER', 13: 'TAKEOFF', 14: 'AVOID_ADSB', 15: 'GUIDED',
  17: 'QSTABILIZE', 18: 'QHOVER', 19: 'QLOITER', 20: 'QLAND', 21: 'QRTL', 22: 'QAUTOTUNE', 23: 'QACRO',
  24: 'THERMAL', 25: 'LOITER_ALT_QLAND',
};
