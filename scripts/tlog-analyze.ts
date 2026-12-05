// Analyse hors ligne de tlogs Mission Planner : détection des phases et résumé de chaque vol.
//   node scripts/tlog-analyze.ts <fichier.tlog | dossier> [...] [--json sortie.json]
// Les fichiers d'un même dossier sont lus dans l'ordre et enchaînés dans le même suivi :
// un vol coupé par une reconnexion de Mission Planner (nouveau tlog en vol) reste un seul vol.
import fs from 'node:fs';
import path from 'node:path';
import { TlogReader } from '../src/lib/tlog/mavlink.ts';
import { FlightTracker, PHASE_LABELS } from '../src/lib/tlog/flight.ts';
import type { FlightSummary } from '../src/lib/tlog/flight.ts';

const args = process.argv.slice(2);
const jsonAt = args.indexOf('--json');
const jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;

const groups: string[][] = [];
for (const a of args) {
  if (fs.statSync(a).isDirectory()) {
    groups.push(fs.readdirSync(a).filter((f) => f.toLowerCase().endsWith('.tlog')).sort().map((f) => path.join(a, f)));
  } else groups.push([a]);
}

// Heure de Madagascar (UTC+3, pas d'heure d'été)
const hm = (t: number | null) => (t === null ? '  —   ' : new Date(t + 3 * 3600e3).toISOString().slice(11, 19));
const day = (t: number) => new Date(t + 3 * 3600e3).toISOString().slice(0, 10);
const n = (x: number | null | undefined, d = 0) => (x === null || x === undefined ? '—' : x.toFixed(d));

const all: (FlightSummary & { files: string[] })[] = [];
for (const files of groups) {
  const tracker = new FlightTracker();
  let current: string[] = [];
  for (const f of files) {
    const reader = new TlogReader();
    current.push(path.basename(f));
    const before = tracker.flights.length;
    for (const p of reader.push(new Uint8Array(fs.readFileSync(f)))) tracker.push(p);
    for (const fl of tracker.flights.slice(before)) {
      all.push({ ...fl, files: current });
      current = [path.basename(f)];
    }
    if (!tracker.current()) current = [];
  }
  tracker.end();
  const last = tracker.flights[tracker.flights.length - 1];
  if (last && !all.some((a) => a.armedAt === last.armedAt)) all.push({ ...last, files: current });
}

for (const f of all) {
  if (f.neverAirborne) {
    console.log(`\n· ${day(f.armedAt)} ${hm(f.armedAt)} armement sans décollage (${f.files.join(' + ')})`);
    continue;
  }
  const flags = [
    !f.complete && (f.lostAt ? `FIN NON OBSERVÉE (télémétrie perdue à ${hm(f.lostAt)})` : 'INCOMPLET (fin de fichier en vol)'),
    f.dropEstimated && 'largage déduit (hors portée radio), heure estimée',
    f.goArounds && `${f.goArounds} remise(s) des gaz`,
    f.startedInFlight && 'suivi commencé en vol',
    f.qrf && `QRF ? ${f.qrf.mode} à ${hm(f.qrf.t)}`,
    f.gaps.length && `${f.gaps.length} coupure(s) télémétrie (max ${Math.max(...f.gaps.map((g) => g.seconds))} s)`,
  ].filter(Boolean);
  console.log(`\n════ ${day(f.armedAt)}  sysid ${f.vehicle.sysid}  carte ${f.vehicle.boardUid ?? '?'}  (${f.files.join(' + ')})`);
  if (flags.length) console.log('  ⚠ ' + flags.join(' · '));
  console.log(`  Armement ${hm(f.armedAt)}  Décollage ${hm(f.takeoffAt)}  Transition ${hm(f.transitionAt)}  Largage ${hm(f.dropAt)}  Atterr. ${hm(f.landingStartAt)}  Désarm. ${hm(f.disarmedAt)}`);
  console.log(`  Tension ${n(f.voltageStart, 2)} → ${n(f.voltageEnd, 2)} V (mini ${n(f.voltageMin?.v, 2)} V à ${hm(f.voltageMin?.t ?? null)})   Conso principale ${f.mah} mAh + VTOL (${f.vtolSource ?? '—'}) ${f.vtolMah} mAh = ${f.mah + f.vtolMah} mAh`);
  console.log(`  Distance parcourue ${n(f.distanceKm, 1)} km   Alt. croisière ${n(f.cruiseAltAmsl)} m AMSL / ${n(f.cruiseRelAlt)} m rel.   Vent moyen ${n(f.avgWindMs, 1)} m/s du ${n(f.windDirDeg)}°   Vitesse air ${n(f.avgAirspeed, 1)} m/s`);
  if (f.dropPoint) console.log(`  Point de largage (mission) WP${f.dropPoint.seq} ${f.dropPoint.lat.toFixed(5)}, ${f.dropPoint.lon.toFixed(5)}   Mission ${f.mission?.length ?? 0} éléments`);
  for (const p of f.phases) {
    console.log(`    ${PHASE_LABELS[p.id].padEnd(18)} ${hm(p.start)} → ${hm(p.end)}  ${((p.end - p.start) / 60e3).toFixed(1).padStart(5)} min  princ. ${String(p.mah).padStart(6)} mAh  VTOL ${String(p.vtolMah).padStart(5)} mAh  ${n(p.vStart, 2)} → ${n(p.vEnd, 2)} V`);
  }
}

if (jsonOut) {
  fs.writeFileSync(jsonOut, JSON.stringify(all, null, 1));
  console.log(`\n${all.length} vol(s) écrits dans ${jsonOut}`);
}
