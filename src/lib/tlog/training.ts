// Mode entraînement : rejeu d'un vol réel dans lequel on injecte des pannes, en modifiant les paquets MAVLink
// avant le suivi de vol, les instruments et la santé. Tout le cockpit (écarts, projections, alertes vocales,
// point de non-retour) réagit donc comme en vol réel. Rien n'est enregistré ni partagé (mode essai forcé).
//
// Limites : la position et l'horaire restent ceux du vol enregistré. Le vent fort est simulé par la mesure de vent,
// la vitesse sol et une consommation plus forte au kilomètre (le drone avancerait plus lentement : chaque km coûte
// plus de temps, donc plus d'énergie), pas par un vol plus long.
import { MSG, vfrHud, wind as windMsg } from './mavlink.ts';
import type { TlogPacket } from './mavlink.ts';

export type FaultId = 'tension' | 'conso' | 'vent' | 'liaison';

export interface FaultSettings {
  /** chute de tension progressive (cellule faible, connexion) : V perdus en rampS secondes */
  tension: { dropV: number; rampS: number };
  /** surconsommation (hélice abîmée, colis qui traîne, moteur qui chauffe) : courant × factor */
  conso: { factor: number };
  /** vent fort fixé à l'injection, relatif au cap du drone à cet instant */
  vent: { speedMs: number; from: 'face' | 'travers' | 'arriere' };
  /** perte de liaison télémétrie (0 = jusqu'à l'arrêt) */
  liaison: { durationS: number };
}

export const DEFAULT_FAULTS: FaultSettings = {
  tension: { dropV: 2, rampS: 120 },
  conso: { factor: 1.3 },
  vent: { speedMs: 14, from: 'face' },
  liaison: { durationS: 120 },
};

export const FAULT_LABELS: Record<FaultId, string> = {
  tension: 'Chute de tension',
  conso: 'Surconsommation',
  vent: 'Vent fort',
  liaison: 'Perte de liaison',
};

/** résistance interne du pack (Ω) : chute de tension due au courant supplémentaire */
const PACK_R = 0.03;
/** pente de la courbe de décharge en croisière (V par Ah consommé) */
const V_PER_AH = 0.27;

interface ActiveFault { since: number; until: number | null; dir?: number; text: string }

export interface TrainingEvent { t: number; text: string }

export class FaultInjector {
  settings: FaultSettings = structuredClone(DEFAULT_FAULTS);
  active: Partial<Record<FaultId, ActiveFault>> = {};
  /** journal des pannes déclenchées / arrêtées (heure du tlog) */
  events: TrainingEvent[] = [];
  /** au moins une panne a été déclenchée sur ce rejeu */
  used = false;
  /** mAh supplémentaires injectés (surconsommation + vent), gardés après l'arrêt de la panne */
  extraMah = 0;

  private lastConsumed: number | null = null;
  private heading: number | null = null;
  private airspeed: number | null = null;
  private windRec: { speed: number; dir: number } | null = null;
  private lastT = 0;

  /** heure du dernier paquet vu (horloge du tlog) */
  get now() { return this.lastT; }

  isActive(id: FaultId, t = this.lastT): boolean {
    const a = this.active[id];
    return !!a && t >= a.since && (a.until == null || t < a.until);
  }

  start(id: FaultId, t = this.lastT) {
    const s = this.settings;
    let text = FAULT_LABELS[id];
    const a: ActiveFault = { since: t, until: null, text };
    if (id === 'tension') text = a.text = `Chute de tension : −${s.tension.dropV} V en ${Math.round(s.tension.rampS / 60 * 10) / 10} min`;
    if (id === 'conso') text = a.text = `Surconsommation : courant × ${s.conso.factor.toLocaleString('fr-FR')}`;
    if (id === 'vent') {
      const h = this.heading ?? 0;
      a.dir = (h + (s.vent.from === 'face' ? 0 : s.vent.from === 'travers' ? 90 : 180)) % 360;
      text = a.text = `Vent fort : ${s.vent.speedMs} m/s venant du ${Math.round(a.dir)}° (${s.vent.from === 'face' ? 'de face' : s.vent.from === 'travers' ? 'de travers' : 'arrière'} au déclenchement)`;
    }
    if (id === 'liaison') {
      if (s.liaison.durationS > 0) a.until = t + s.liaison.durationS * 1000;
      const d = s.liaison.durationS;
      const dur = d >= 60 ? `${Math.floor(d / 60)} min${d % 60 ? ` ${d % 60} s` : ''}` : `${d} s`;
      text = a.text = `Perte de liaison${d > 0 ? ` : ${dur}` : " jusqu'à l'arrêt"}`;
    }
    this.active[id] = a;
    this.used = true;
    this.events.push({ t, text: `Panne déclenchée · ${text}` });
  }

  stop(id: FaultId, t = this.lastT) {
    if (!this.active[id]) return;
    delete this.active[id];
    this.events.push({ t, text: `Panne arrêtée · ${FAULT_LABELS[id]}` });
  }

  /** paquet modifié (copie), ou null s'il est supprimé (perte de liaison) */
  apply(p: TlogPacket): TlogPacket | null {
    const t = p.time;
    this.lastT = Math.max(this.lastT, t);
    // fin automatique d'une perte de liaison limitée
    const li = this.active.liaison;
    if (li && li.until != null && t >= li.until) {
      delete this.active.liaison;
      this.events.push({ t, text: 'Liaison rétablie (fin de la panne simulée)' });
    }
    // relevés bruts du vol enregistré (avant modification)
    if (p.comp === 1 && p.msgId === MSG.VFR_HUD) { const h = vfrHud(p.payload); this.heading = h.heading; this.airspeed = h.airspeed; }
    if (p.comp === 1 && p.msgId === MSG.WIND) { const w = windMsg(p.payload); this.windRec = { speed: w.speed, dir: w.direction }; }
    if (this.isActive('liaison', t)) return null;

    const tension = this.active.tension, conso = this.active.conso, vent = this.active.vent;
    const isBattery = p.comp === 1 && p.msgId === MSG.BATTERY_STATUS;
    const isWind = !!vent && p.comp === 1 && (p.msgId === MSG.WIND || p.msgId === MSG.VFR_HUD);
    if (!isBattery && !isWind) return p;
    // batterie sans panne en cours ni supplément : on suit seulement le compteur (base des suppléments à venir)
    if (isBattery && !tension && !conso && !vent && this.extraMah === 0) {
      if (p.payload.getUint8(32) === 0 && p.payload.getInt32(0, true) >= 0) this.lastConsumed = p.payload.getInt32(0, true);
      return p;
    }

    const buf = new Uint8Array(p.payload.byteLength);
    buf.set(new Uint8Array(p.payload.buffer, p.payload.byteOffset, p.payload.byteLength));
    const d = new DataView(buf.buffer);

    if (isBattery && d.getUint8(32) === 0) {
      const consumed = d.getInt32(0, true);
      const current = d.getInt16(30, true);
      const factor = (conso ? this.settings.conso.factor : 1) * this.windFactor(vent);
      if (consumed >= 0) {
        // un compteur qui repart de zéro (redémarrage du drone) remet le supplément à zéro
        if (this.lastConsumed != null && consumed < this.lastConsumed - 50) this.extraMah = 0;
        if (this.lastConsumed != null && consumed > this.lastConsumed) this.extraMah += (consumed - this.lastConsumed) * (factor - 1);
        this.lastConsumed = consumed;
        if (this.extraMah > 0) d.setInt32(0, Math.round(consumed + this.extraMah), true);
      }
      let dv = (this.extraMah / 1000) * V_PER_AH;
      if (conso && current !== -1) {
        const a = current / 100;
        const extraA = a * (this.settings.conso.factor - 1);
        d.setInt16(30, Math.max(-32768, Math.min(32767, Math.round((a + extraA) * 100))), true);
        dv += extraA * PACK_R;
      }
      if (tension) dv += this.settings.tension.dropV * Math.min(1, (t - tension.since) / Math.max(1, this.settings.tension.rampS * 1000));
      const v0 = d.getUint16(10, true);
      if (v0 !== 0xffff && dv > 0) d.setUint16(10, Math.max(0, Math.round(v0 - dv * 1000)), true);
    } else if (isWind && p.msgId === MSG.WIND) {
      d.setFloat32(0, vent!.dir!, true);
      d.setFloat32(4, this.settings.vent.speedMs, true);
    } else if (isWind && p.msgId === MSG.VFR_HUD) {
      const gs = d.getFloat32(4, true);
      d.setFloat32(4, Math.max(1, gs - this.extraHeadwind(vent)), true);
    }
    return { ...p, payload: d };
  }

  /** vent de face ajouté par la panne (m/s) au cap actuel, par rapport au vent mesuré pendant le vol enregistré */
  private extraHeadwind(vent: ActiveFault | undefined): number {
    if (!vent || this.heading == null) return 0;
    const r = Math.PI / 180;
    const inj = this.settings.vent.speedMs * Math.cos((this.heading - vent.dir!) * r);
    const rec = this.windRec ? this.windRec.speed * Math.cos((this.heading - this.windRec.dir) * r) : 0;
    return inj - rec;
  }

  /** énergie par km : rapport des vitesses sol (même vitesse air, donc même courant, mais plus de temps par km) */
  private windFactor(vent: ActiveFault | undefined): number {
    if (!vent || this.airspeed == null || this.airspeed < 15) return 1;
    const as = this.airspeed;
    const dh = this.extraHeadwind(vent);
    return Math.min(2.5, Math.max(0.6, as / Math.max(as * 0.4, as - dh)));
  }
}
