// Passage d'un vol détecté dans le tlog aux champs de la table flights.
// Conventions (décidées le 2026-12-04) :
//  - consumption_mah = compteur mAh de la batterie principale depuis la mise sous tension, comme le relèvent les pilotes ;
//  - distance_km = trace réellement volée (plus précise que la distance prévue pour les études de consommation) ;
//  - heures en heure de Madagascar (UTC+3, sans heure d'été) ; atterrissage = désarmement.
import type { FlightSummary } from './flight.ts';

const MG_OFFSET_MS = 3 * 3600e3;
const local = (t: number) => new Date(t + MG_OFFSET_MS).toISOString();
export const mgDate = (t: number) => local(t).slice(0, 10);
export const mgTime = (t: number) => local(t).slice(11, 19);

export interface TlogFlightFields {
  flight_date: string;
  takeoff_time: string;
  drop_time: string | null;
  landing_time: string | null;
  voltage_start_v: number | null;
  voltage_end_v: number | null;
  consumption_mah: number | null;
  distance_km: number;
  cruise_altitude_m: number | null;
  avg_wind_ms: number | null;
  wind_direction_deg: number | null;
  qrf: boolean;
  qrf_time: string | null;
}

const round = (v: number | null, d = 0) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

export function toFlightFields(f: FlightSummary): TlogFlightFields {
  const takeoff = f.takeoffAt ?? f.armedAt;
  return {
    flight_date: mgDate(takeoff),
    takeoff_time: mgTime(takeoff),
    drop_time: f.dropAt === null ? null : mgTime(f.dropAt),
    landing_time: f.disarmedAt === null ? null : mgTime(f.disarmedAt),
    voltage_start_v: round(f.voltageStart, 2),
    voltage_end_v: round(f.voltageEnd, 2),
    consumption_mah: f.mahCounter,
    distance_km: round(f.distanceKm, 2)!,
    cruise_altitude_m: round(f.cruiseAltAmsl),
    avg_wind_ms: round(f.avgWindMs, 1),
    wind_direction_deg: round(f.windDirDeg),
    qrf: f.qrf !== null,
    qrf_time: f.qrf ? mgTime(f.qrf.t) : null,
  };
}

/**
 * Armement sans vol : désarmé sans avoir décollé, ou « vol » de quelques secondes sans déplacement (test au sol,
 * battement d'armement dû à des paquets reçus dans le désordre par deux liaisons). Jamais proposé à l'enregistrement :
 * il compterait un cycle pour les batteries et les pièces montées. Cas réel : MAL2.2, 11/12/2026 14:25:23.
 */
export function isGroundCycle(f: FlightSummary): boolean {
  if (f.neverAirborne || f.takeoffAt === null) return true;
  return f.disarmedAt !== null && f.disarmedAt - f.takeoffAt < 20000 && f.distanceKm < 0.05;
}

/** Points à faire vérifier par le pilote avant d'enregistrer le vol */
export function flightWarnings(f: FlightSummary): string[] {
  const w: string[] = [];
  if (!f.complete) w.push(f.lostAt ? 'Fin du vol non observée (télémétrie perdue) : heure d\'atterrissage et tension de fin inconnues.' : 'Vol en cours ou fichier interrompu en vol.');
  if (f.startedInFlight) w.push('Suivi commencé drone déjà armé : tension de départ et consommation incomplètes.');
  if (f.dropEstimated) w.push('Largage non vu (hors portée radio) : heure estimée.');
  if (f.dropAt === null && !f.qrf && f.transitionAt !== null) w.push('Aucun largage détecté.');
  if (f.qrf) w.push(`Retour anticipé probable (${f.qrf.mode}) : préciser la cause du QRF.`);
  if (f.goArounds) w.push(`${f.goArounds} remise(s) des gaz à l'atterrissage.`);
  if (f.gaps.some((g) => g.seconds >= 30)) w.push(`Coupures de télémétrie (jusqu'à ${Math.max(...f.gaps.map((g) => g.seconds))} s) : valeurs interpolées sur ces périodes.`);
  return w;
}
