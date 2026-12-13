// Préparation du vol dans le cockpit (destination, type, pack, pilotes, colis) et enregistrement du vol
// après l'atterrissage, d'un clic. Les valeurs sont déduites (mission du tlog, dernier vol du drone, compte
// connecté) : le pilote ne fait que vérifier. L'enregistrement passe par save_flight, comme le formulaire.
import { useEffect, useState } from 'react';
import { supabase, unwrap } from '../../lib/supabase';
import type { BatteryStatusRow, Drone, FlightPilot, FlightType, HealthFacility, Organization, PackStatusRow, Pilot, QrfCause } from '../../lib/types';
import type { FlightSummary } from '../../lib/tlog/flight';
import type { MissionItem } from '../../lib/tlog/mavlink';
import { findDropPoint, haversineKm } from '../../lib/tlog/flight';
import { isGroundCycle, mgDate, mgTime, toFlightFields } from '../../lib/tlog/flightFields';
import { estimateTakeoff } from '../../lib/tlog/compare';
import { packBatteryType } from '../../lib/windpath';
import { enqueue, flightKey, isQueued, planEstimate, rememberSaved, savedFlightId, submitJob, tlogKey, windpathRecord } from '../../lib/gcsFlights';
import type { SaveJob } from '../../lib/gcsFlights';
import type { BatteryType } from '../../lib/windpath';
import type { WindpathEstimate } from '../../lib/windpathEngine';
import { batteryCode } from '../../lib/format';
import { num } from './instruments';

/** distance maximale entre le point de largage de la mission et le CSB proposé */
const DEST_MATCH_KM = 3;

export interface Prep {
  destinationId: string;
  flightType: FlightType;
  organization: Organization;
  packId: string;
  pilot1: string;
  pilot2: string;
  payloadKg: string;
  qrfCause: QrfCause | '';
}

export interface PrepRefs {
  facilities: HealthFacility[];
  pilots: Pilot[];
  packs: PackStatusRow[];
  batteries: BatteryStatusRow[];
  last: { destination_id: string | null; battery_pack_id: string | null; payload_kg: number | null; flight_type: FlightType; organization: Organization; pilots: FlightPilot[] } | null;
}

/** listes du drone port du drone + dernier vol du drone (valeurs proposées) */
export async function loadPrepRefs(drone: Drone): Promise<PrepRefs> {
  const port = drone.drone_port_id;
  const [facilities, pilots, packs, batteries, last] = await Promise.all([
    supabase.from('health_facilities').select('*').eq('active', true).order('name'),
    supabase.from('pilots').select('*').eq('active', true).order('full_name'),
    supabase.from('v_pack_status').select('*').order('pack_number'),
    supabase.from('v_battery_status').select('*'),
    supabase.from('flights').select('id, destination_id, battery_pack_id, payload_kg, flight_type, organization')
      .eq('drone_id', drone.id).order('flight_date', { ascending: false }).order('takeoff_time', { ascending: false }).limit(1),
  ]);
  const inPort = (id: string | null) => !port || !id || id === port;
  const lastRow = (unwrap(last) as { id: string; destination_id: string | null; battery_pack_id: string | null; payload_kg: number | null; flight_type: FlightType; organization: Organization }[])[0];
  const crew = lastRow ? unwrap(await supabase.from('flight_pilots').select('*').eq('flight_id', lastRow.id)) as FlightPilot[] : [];
  return {
    facilities: (unwrap(facilities) as HealthFacility[]).filter((f) => inPort(f.drone_port_id)),
    pilots: (unwrap(pilots) as Pilot[]).filter((p) => inPort(p.drone_port_id)),
    packs: (unwrap(packs) as PackStatusRow[]).filter((p) => p.status === 'en_service' && inPort(p.drone_port_id)),
    batteries: unwrap(batteries) as BatteryStatusRow[],
    last: lastRow ? { ...lastRow, pilots: crew } : null,
  };
}

/** CSB le plus proche du point de largage de la mission (null si aucun à moins de 3 km) */
export function guessDestination(mission: MissionItem[] | null, facilities: HealthFacility[]): string | null {
  const drop = mission ? findDropPoint(mission) : null;
  if (!drop) return null;
  let best: { id: string; d: number } | null = null;
  for (const f of facilities) {
    if (f.latitude == null || f.longitude == null) continue;
    const d = haversineKm(drop, { lat: Number(f.latitude), lon: Number(f.longitude) });
    if (!best || d < best.d) best = { id: f.id, d };
  }
  return best && best.d <= DEST_MATCH_KM ? best.id : null;
}

/** valeurs proposées : mission (largage → livraison, CSB le plus proche), dernier vol, compte connecté */
export function defaultPrep(refs: PrepRefs, mission: MissionItem[] | null, myPilotId: string | null): Prep {
  const hasDrop = !!(mission && findDropPoint(mission));
  const crew = refs.last?.pilots ?? [];
  const lastPilot1 = crew.find((c) => c.role === 'pilote')?.pilot_id ?? '';
  const lastPilot2 = crew.find((c) => c.role === 'copilote')?.pilot_id ?? '';
  const valid = (id: string | null | undefined) => (id && refs.pilots.some((p) => p.id === id) ? id : '');
  const pilot1 = valid(myPilotId) || valid(lastPilot1);
  const pilot2 = [lastPilot2, lastPilot1].map(valid).find((id) => id && id !== pilot1) ?? '';
  const packId = refs.last?.battery_pack_id && refs.packs.some((p) => p.id === refs.last!.battery_pack_id) ? refs.last.battery_pack_id : '';
  return {
    destinationId: guessDestination(mission, refs.facilities) ?? '',
    flightType: mission ? (hasDrop ? 'livraison' : 'controle') : refs.last?.flight_type ?? 'livraison',
    organization: refs.last?.organization ?? 'UNFPA',
    packId,
    pilot1,
    pilot2,
    payloadKg: refs.last?.payload_kg != null ? String(refs.last.payload_kg).replace('.', ',') : '',
    qrfCause: '',
  };
}

export function packBatteries(refs: PrepRefs, packId: string) {
  return {
    a: refs.batteries.find((b) => b.pack_id === packId && b.position === 'A') ?? null,
    b: refs.batteries.find((b) => b.pack_id === packId && b.position === 'B') ?? null,
  };
}

/** capacité réelle (derniers tests) et type de batterie du pack, pour l'estimation WindPath */
export function packEnergy(refs: PrepRefs | null, packId: string): { capacityMah: number | null; batteryType: BatteryType | null; label: string } {
  if (!refs || !packId) return { capacityMah: null, batteryType: null, label: 'pack à choisir' };
  const { a, b } = packBatteries(refs, packId);
  const bats = [a, b].filter((x): x is BatteryStatusRow => !!x);
  const pack = refs.packs.find((p) => p.id === packId);
  return {
    capacityMah: bats.reduce((s, x) => s + Number(x.last_measured_mah ?? x.capacity_mah ?? 0), 0) || null,
    batteryType: packBatteryType(bats.map((x) => x.capacity_mah)),
    label: `pack ${pack?.pack_number ?? '?'}${bats.length ? ` (${bats.map(batteryCode).join(' + ')})` : ''}`,
  };
}

export function prepProblems(p: Prep): string[] {
  const out: string[] = [];
  if (!p.pilot1) out.push('pilote');
  if (p.pilot2 && p.pilot2 === p.pilot1) out.push('les deux pilotes doivent être différents');
  if (p.flightType === 'livraison' && !p.destinationId) out.push('CSB de destination');
  if (!p.packId) out.push('pack de batterie');
  if (p.payloadKg === '' && p.flightType === 'livraison') out.push('poids du colis');
  return out;
}

// ---------------------------------------------------------------------------------------------
// Formulaire

export function PrepForm({ refs, prep, onChange, onValidate, validated, compact = false }: {
  refs: PrepRefs; prep: Prep; onChange: (p: Prep) => void; onValidate?: () => void; validated: boolean; compact?: boolean;
}) {
  const set = <K extends keyof Prep>(k: K, v: Prep[K]) => onChange({ ...prep, [k]: v });
  const missing = prepProblems(prep);
  const kg = Number(prep.payloadKg.replace(',', '.'));
  const step = (d: number) => set('payloadKg', String(Math.max(0, Math.round(((Number.isFinite(kg) ? kg : 0) + d) * 10) / 10)).replace('.', ','));
  const energy = packEnergy(refs, prep.packId);
  return (
    <div className={`ck-prep${compact ? ' is-compact' : ''}`}>
      <div className="ck-prep-type" role="radiogroup" aria-label="Type de vol">
        {([['livraison', 'Livraison'], ['controle', 'Vol de contrôle']] as const).map(([v, l]) => (
          <button key={v} type="button" role="radio" aria-checked={prep.flightType === v} className={`ck-chip${prep.flightType === v ? ' is-on' : ''}`} onClick={() => set('flightType', v)}>{l}</button>
        ))}
        <select className="ck-select" value={prep.organization} onChange={(e) => set('organization', e.target.value as Organization)} aria-label="Organisation">
          <option value="UNFPA">UNFPA</option><option value="MINSAN">MINSAN</option><option value="AUTRE">Autre</option>
        </select>
      </div>
      <label className="ck-field">
        <span>Destination (CSB){prep.flightType === 'livraison' && <b>*</b>}</span>
        <select className="ck-select" value={prep.destinationId} onChange={(e) => set('destinationId', e.target.value)}>
          <option value="">— à choisir —</option>
          {refs.facilities.map((f) => <option key={f.id} value={f.id}>{f.name}{f.code ? ` (${f.code})` : ''}</option>)}
        </select>
      </label>
      <label className="ck-field">
        <span>Pack de batterie<b>*</b></span>
        <select className="ck-select" value={prep.packId} onChange={(e) => set('packId', e.target.value)}>
          <option value="">— à choisir —</option>
          {refs.packs.map((p) => {
            const { a, b } = packBatteries(refs, p.id);
            return <option key={p.id} value={p.id}>Pack {p.pack_number} · {[a, b].map((x) => (x ? batteryCode(x) : '—')).join(' + ')}{p.min_health_pct != null ? ` · santé ${num(p.min_health_pct)} %` : ''}</option>;
          })}
        </select>
        {prep.packId && <small>{energy.capacityMah ? `${num(energy.capacityMah)} mAh réels` : 'capacité inconnue'}{energy.batteryType ? ` · ${energy.batteryType} Ah` : ''}</small>}
      </label>
      <div className="ck-field-row">
        <label className="ck-field">
          <span>Commandant de bord<b>*</b></span>
          <select className="ck-select" value={prep.pilot1} onChange={(e) => set('pilot1', e.target.value)}>
            <option value="">— à choisir —</option>
            {refs.pilots.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
          </select>
        </label>
        <label className="ck-field">
          <span>Copilote</span>
          <select className="ck-select" value={prep.pilot2} onChange={(e) => set('pilot2', e.target.value)}>
            <option value="">— aucun —</option>
            {refs.pilots.filter((p) => p.id !== prep.pilot1).map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}
          </select>
        </label>
        <button type="button" className="ck-btn ck-swap" disabled={!prep.pilot2} onClick={() => onChange({ ...prep, pilot1: prep.pilot2, pilot2: prep.pilot1 })}
          title="Échanger commandant de bord et copilote" aria-label="Échanger commandant de bord et copilote">⇄</button>
      </div>
      <div className="ck-field">
        <span>Poids du colis</span>
        <div className="ck-stepper">
          <button type="button" className="ck-btn" onClick={() => step(-0.1)} aria-label="Moins 100 g">−</button>
          <input className="ck-input" inputMode="decimal" value={prep.payloadKg} placeholder="0,0" onChange={(e) => set('payloadKg', e.target.value)} aria-label="Poids du colis en kg" />
          <span className="ck-unit">kg</span>
          <button type="button" className="ck-btn" onClick={() => step(0.1)} aria-label="Plus 100 g">+</button>
        </div>
      </div>
      {onValidate && (
        <div className="ck-prep-foot">
          {missing.length > 0 ? <span className="ck-prep-missing">▲ à compléter : {missing.join(', ')}</span>
            : <span className="ck-prep-ok">{validated ? '✓ préparation validée' : 'valeurs proposées : vérifiez puis validez'}</span>}
          <button type="button" className="ck-btn is-primary" onClick={onValidate}>{validated ? 'Mettre à jour' : 'Valider'}</button>
        </div>
      )}
    </div>
  );
}

/** Résumé d'une ligne (en vol) */
export function prepSummary(refs: PrepRefs | null, p: Prep): string {
  if (!refs) return '';
  const dest = refs.facilities.find((f) => f.id === p.destinationId)?.name;
  const pilots = [p.pilot1, p.pilot2].map((id) => refs.pilots.find((x) => x.id === id)?.full_name).filter(Boolean).join(' · ');
  return [p.flightType === 'livraison' ? (dest ?? 'CSB ?') : 'contrôle', packEnergy(refs, p.packId).label, p.payloadKg ? `${p.payloadKg.replace('.', ',')} kg` : null, pilots || 'pilote ?']
    .filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------------------------------------
// Enregistrement (save_tlog_flight : une seule fois par vol ; hors ligne, mis en file d'attente)

export { flightKey, savedFlightId } from '../../lib/gcsFlights';

export type SaveOutcome = { id: string; manual: boolean; queued?: false } | { queued: true };

/** Fin d'un vol non observée (télémétrie perdue) : valeurs relevées par le pilote */
export interface EndFix {
  /** heure d'atterrissage, HH:MM (heure de Madagascar) */
  landingTime: string;
  /** compteur mAh de la batterie principale relevé après l'atterrissage */
  mah: number;
  /** tension de fin (V), facultative */
  voltage: number | null;
}

/** Crée le vol avec les valeurs du tlog et de la préparation, puis l'estimation et la mission WindPath */
export async function saveTlogFlight({ drone, f, prep, refs, est, warnings, health, endFix, note }: {
  drone: Drone; f: FlightSummary; prep: Prep; refs: PrepRefs; est: WindpathEstimate | null; warnings: string[];
  health: SaveJob['health']; endFix?: EndFix | null;
  /** ajoutée à l'observation (ex. vol rattrapé par la vérification des vols du poste) */
  note?: string;
}): Promise<SaveOutcome> {
  if (isGroundCycle(f)) throw new Error("Armement au sol sans vol : rien à enregistrer.");
  const ff = toFlightFields(f);
  const missing = prepProblems(prep);
  if (missing.length) throw new Error(`À compléter avant l'enregistrement : ${missing.join(', ')}.`);
  const notes: string[] = note ? [note] : [];
  // suivi commencé drone déjà armé sans vol gardé à reprendre (cas devenu rare : l'état du vol est repris après un
  // redémarrage de l'application) : l'heure « de décollage » du tlog est le début du suivi, estimée d'après le plan
  let realTakeoffAt = f.takeoffAt;
  if (f.startedInFlight) {
    const at = est ? estimateTakeoff(est, f) : null;
    if (at !== null && f.takeoffAt !== null && at < f.takeoffAt && mgDate(at) === ff.flight_date) {
      realTakeoffAt = at;
      ff.takeoff_time = mgTime(at);
      notes.push(`Décollage estimé d'après le plan WindPath (suivi commencé à ${mgTime(f.takeoffAt)}).`);
    } else notes.push('Heure de décollage = début du suivi (à corriger).');
  }
  if (!ff.landing_time && endFix) {
    // la tension et le compteur relevés à la coupure ne sont pas ceux de la fin du vol : remplacés par la saisie
    if (!/^\d{2}:\d{2}$/.test(endFix.landingTime)) throw new Error("Heure d'atterrissage invalide (HH:MM).");
    if (`${endFix.landingTime}:00` <= ff.takeoff_time) throw new Error("L'heure d'atterrissage doit suivre le décollage.");
    if (!Number.isFinite(endFix.mah) || endFix.mah <= 0 || endFix.mah > 200000) throw new Error('Consommation (mAh) invalide.');
    if (endFix.voltage != null && (!Number.isFinite(endFix.voltage) || endFix.voltage < 30 || endFix.voltage > 60)) throw new Error('Tension de fin invalide.');
    ff.landing_time = `${endFix.landingTime}:00`;
    ff.consumption_mah = Math.round(endFix.mah);
    ff.voltage_end_v = endFix.voltage;
    notes.push(`Fin du vol saisie par le pilote (heure d'atterrissage, compteur mAh${endFix.voltage != null ? ', tension' : ''}).`);
  }
  if (!ff.landing_time) throw new Error("Heure d'atterrissage inconnue (fin du vol non observée) : saisissez-la ci-dessus.");
  if (ff.qrf && !prep.qrfCause) throw new Error('QRF détecté : indiquez sa cause (météo, technique ou autre).');
  const kg = prep.payloadKg === '' ? null : Number(prep.payloadKg.replace(',', '.'));
  if (kg != null && (!Number.isFinite(kg) || kg < 0 || kg > 10)) throw new Error('Poids du colis invalide.');

  const { a, b } = packBatteries(refs, prep.packId);
  const data = {
    drone_id: drone.id,
    destination_id: prep.destinationId || null,
    flight_type: prep.flightType,
    organization: prep.organization,
    organization_other: null,
    distance_km: ff.distance_km,
    cruise_altitude_m: ff.cruise_altitude_m,
    voltage_start_v: ff.voltage_start_v,
    voltage_end_v: ff.voltage_end_v,
    qrf: ff.qrf,
    qrf_cause: ff.qrf ? prep.qrfCause : null,
    qrf_conditions: null,
    qrf_time: ff.qrf ? ff.qrf_time : null,
    qrf_details: ff.qrf && f.qrf ? `Détecté dans le tlog : ${f.qrf.mode}` : null,
    retry_of_flight_id: null,
    flight_date: ff.flight_date,
    takeoff_time: ff.takeoff_time,
    drop_time: ff.qrf ? null : ff.drop_time,
    landing_time: ff.landing_time,
    payload_kg: kg,
    avg_wind_ms: ff.avg_wind_ms,
    wind_direction_deg: ff.wind_direction_deg,
    consumption_mah: ff.consumption_mah,
    battery_pack_id: prep.packId || null,
    battery_1_id: a?.id ?? null,
    battery_2_id: b?.id ?? null,
    observation: ['Créé depuis le tlog (application GCS).', ...warnings, ...notes].join(' '),
  };
  const job: SaveJob = {
    key: tlogKey(f),
    localKey: flightKey(drone.id, f),
    label: `${drone.code} ${ff.flight_date.split('-').reverse().join('/')} ${ff.takeoff_time.slice(0, 5)}`,
    data,
    pilots: [prep.pilot1, prep.pilot2].filter(Boolean),
    estimate: est && realTakeoffAt !== null && est.points.length ? planEstimate(est, realTakeoffAt) : null,
    record: est ? windpathRecord(est, f.startedInFlight ? { ...f, takeoffAt: realTakeoffAt } : f) : null,
    health,
    queuedAt: Date.now(),
  };
  try {
    const res = await submitJob(job);
    return { id: res.id, manual: res.manual };
  } catch (e) {
    if (!(e as { network?: boolean }).network) throw e;
    enqueue(job);
    return { queued: true };
  }
}

/** état de l'enregistrement d'un vol : sur ce poste, sinon en base (clé tlog), et file d'attente hors ligne */
export function useSavedFlight(localKey: string | null, key: string | null) {
  const [id, setId] = useState<string | null>(() => (localKey ? savedFlightId(localKey) : null));
  const [queued, setQueued] = useState(() => (localKey ? isQueued(localKey) : false));
  useEffect(() => {
    setId(localKey ? savedFlightId(localKey) : null);
    setQueued(localKey ? isQueued(localKey) : false);
    if (!localKey || !key || savedFlightId(localKey)) return;
    // enregistré depuis un autre poste (ou avant une réinstallation) : retrouvé par sa clé tlog
    let alive = true;
    void supabase.from('flights').select('id').eq('tlog_key', key).maybeSingle().then(({ data }) => {
      if (alive && data) { rememberSaved(localKey, (data as { id: string }).id); setId((data as { id: string }).id); }
    });
    return () => { alive = false; };
  }, [localKey, key]);
  // la file d'attente se vide au retour du réseau
  useEffect(() => {
    if (!localKey) return;
    const sync = () => { setQueued(isQueued(localKey)); const s = savedFlightId(localKey); if (s) setId(s); };
    window.addEventListener('uav-gcs-queue', sync);
    return () => window.removeEventListener('uav-gcs-queue', sync);
  }, [localKey]);
  return { id, setId, queued, setQueued };
}
