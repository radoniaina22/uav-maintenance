/**
 * Vol de démonstration pour tester le dossier du vol (CRM + rapport WindPath) en LOCAL.
 *
 *   node scripts/demo-dossier-vol.mjs create   → crée un vol clôturé « DÉMO » avec sa mission WindPath
 *   node scripts/demo-dossier-vol.mjs clean    → supprime tous les vols « DÉMO » et leurs données liées
 *
 * Le vol est rattaché au premier pilote ayant un compte (vous) : ouvrez le lien affiché,
 * cliquez « Signer » : le PDF combiné est enregistré automatiquement.
 * Refuse de s'exécuter sur autre chose que la base Supabase locale.
 */
import { execSync } from 'node:child_process';
import postgres from 'postgres';
import { createClient } from '@supabase/supabase-js';

const MARK = 'DÉMO dossier du vol';
const env = Object.fromEntries(execSync('npx supabase status -o env', { encoding: 'utf8' })
  .split(/\r?\n/).map((l) => l.match(/^([A-Z_]+)="?(.*?)"?$/)).filter(Boolean).map((m) => [m[1], m[2]]));
if (!/^http:\/\/(127\.0\.0\.1|localhost)/.test(env.API_URL ?? '')) throw new Error('Base locale introuvable (npm run db:start) : rien n\'est fait.');
const sql = postgres(env.DB_URL, { max: 1, onnotice: () => {} });
const admin = createClient(env.API_URL, env.SERVICE_ROLE_KEY, { auth: { persistSession: false } });

async function clean() {
  await sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    const ids = (await tx`select id from flights where observation like ${MARK + '%'}`).map((r) => r.id);
    if (!ids.length) { console.log('Aucun vol de démonstration.'); return; }
    for (const t of ['crm_signatures', 'flight_plan_estimates', 'flight_windpath_records', 'technical_reports', 'logbook_entries', 'flight_pilots']) {
      await tx`delete from ${tx(t)} where flight_id = any(${ids})`;
    }
    await tx`delete from flights where id = any(${ids})`;
    await tx`delete from audit_log where record_id = any(${ids.map(String)})`;
    console.log(`${ids.length} vol(s) de démonstration supprimé(s).`);
  });
}

async function create() {
  const [pilot] = await sql`select pi.id, pi.full_name, pi.drone_port_id from profiles pr join pilots pi on pi.id = pr.pilot_id order by pr.created_at limit 1`;
  if (!pilot) throw new Error('Aucun compte lié à un pilote.');
  const [port] = await sql`select id, name, latitude::float8 lat, longitude::float8 lon from drone_ports where id = ${pilot.drone_port_id}`;
  const [drone] = await sql`select id, code from drones where drone_port_id = ${port.id} and status = 'operationnel' order by code desc limit 1`;
  const [dest] = await sql`select f.id, f.name, f.latitude::float8 lat, f.longitude::float8 lon from health_facilities f
    where f.drone_port_id = ${port.id} and f.active and f.latitude is not null
    order by (select count(*) from flights v where v.destination_id = f.id) desc limit 1`;
  if (!drone || !dest) throw new Error('Drone opérationnel ou destination introuvable pour ce drone port.');

  // route : drone port → décollage vertical → mi-chemin → largage → mi-chemin → atterrissage au drone port
  const mid = { lat: (port.lat + dest.lat) / 2 + 0.01, lon: (port.lon + dest.lon) / 2 - 0.01 };
  const route = [
    { n: '0', ...port, alt: 1100, phases: [] },
    { n: '1', ...port, alt: 120, phases: ['Takeoff', 'Climbing'] },
    { n: '2', ...mid, alt: 150, phases: ['Climbing'] },
    { n: '3', lat: dest.lat, lon: dest.lon, alt: 150, phases: ['Cruise', 'Dropping'], drop: true },
    { n: '5', ...mid, alt: 150, phases: ['Cruise'] },
    { n: '6', ...port, alt: 0, phases: ['Landing', 'Descending'] },
  ];
  const dist = (a, b) => {
    const R = 6371000, r = Math.PI / 180;
    const x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r), y = (b.lat - a.lat) * r;
    return Math.hypot(x, y) * R;
  };
  const now = Date.now();
  const t0 = Math.floor((now - 55 * 60000) / 60000) * 60000; // décollage il y a ~55 min
  let eta = t0, estCum = 86, realCum = 90, v = 50.1;
  let km = 0;
  const points = route.map((p, i) => {
    const d = i ? dist(route[i - 1], p) : 0;
    km += d / 1000;
    const leg = i <= 1 ? (i ? 0 : 0) : Math.round(d * 0.2);  // ~200 mAh/km
    if (i) { eta += i === 1 ? 32000 : Math.round((d / 19.5) * 1000); estCum += leg; realCum += Math.round(leg * 1.05); v -= i === 1 ? 0.2 : 0.4; }
    const late = i === 0 ? 0 : 50000 + i * 8000;                // dérive de retard
    const auto = p.n === '5';                                    // point non saisi : estimation appliquée
    return {
      n: p.n, name: null, lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6), alt: p.alt, phases: p.phases, drop: Boolean(p.drop),
      eta, pass: eta + late, passAuto: auto,
      windMs: 4.2 + i * 0.6, windDir: 110 + i * 4, gust: 7.5 + i * 0.5, groundSpeed: 19.5, currentA: i > 1 ? 16.1 : null,
      estLegMah: i ? leg : null, estCumMah: estCum,
      realCumMah: i === 0 ? null : auto ? estCum + Math.round((realCum - estCum) * 0.9) : realCum, mahAuto: auto,
      estV: +v.toFixed(2), realV: +(v - 0.15).toFixed(2), vAuto: auto,
    };
  });
  const last = points[points.length - 1], drop = points.find((p) => p.drop);
  const hhmm = (ts) => new Date(ts).toTimeString().slice(0, 5);
  const today = new Date(t0).toLocaleDateString('sv-SE'); // AAAA-MM-JJ (heure locale)
  const record = {
    v: 1, capturedAt: last.pass + 120000, missionName: `${port.name} → ${dest.name} (démo)`, planId: null,
    takeoffPlanned: `${today}T${hhmm(t0)}`, capacityMah: 60000, departureVoltage: 49.97, payloadKg: 4.3, cruiseSpeedMs: 23, reservePct: 20,
    windCheckedAt: t0 - 12 * 60000,
    summary: { distanceKm: +km.toFixed(2), estimatedMah: last.estCumMah, finalVoltage: last.estV,
      marginPct: +(100 * (1 - (last.estCumMah * 1.2) / 60000)).toFixed(1), durationMin: Math.round((last.eta - t0) / 60000),
      maxWindMs: Math.max(...points.map((p) => p.windMs)), maxGustMs: Math.max(...points.map((p) => p.gust)),
      delayS: Math.round((last.pass - last.eta) / 1000) },
    points,
  };

  const { data: id, error } = await admin.rpc('save_flight', {
    p_id: null, p_pilot_ids: [pilot.id], p_data: {
      drone_id: drone.id, destination_id: dest.id, flight_date: today,
      takeoff_time: hhmm(points[0].pass), drop_time: hhmm(drop.pass), landing_time: hhmm(last.pass),
      flight_type: 'livraison', organization: 'UNFPA', distance_km: +km.toFixed(1), payload_kg: 4.3,
      consumption_mah: last.realCumMah, voltage_start_v: 49.97, voltage_end_v: last.realV,
      observation: `${MARK} — à supprimer avec « node scripts/demo-dossier-vol.mjs clean »`,
    },
  });
  if (error) throw new Error(`save_flight : ${error.message}`);
  for (const [what, p] of [
    ['mission WindPath', admin.from('flight_windpath_records').upsert({ flight_id: id, record })],
    ['clôture', admin.rpc('close_flight', { p_id: id })],
  ]) { const { error: e } = await p; if (e) throw new Error(`${what} : ${e.message}`); }

  console.log(`Vol de démonstration créé : ${drone.code} · ${port.name} → ${dest.name} · ${today} ${hhmm(points[0].pass)}`);
  console.log(`Pilote (commandant de bord) : ${pilot.full_name}`);
  console.log(`Ouvrez le CRM, puis cliquez « Signer » :  http://localhost:5173/#/vols/${id}/crm`);
}

try {
  const cmd = process.argv[2];
  if (cmd === 'create') await create();
  else if (cmd === 'clean') await clean();
  else console.log('Usage : node scripts/demo-dossier-vol.mjs create | clean');
} finally {
  await sql.end();
}
