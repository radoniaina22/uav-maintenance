// Estimation WindPath automatique pour la page Pilotage.
// WindPath (public/windpath/, non modifié) est chargé dans un iframe invisible du même domaine, SANS le pont
// de la page Planification (sa sauvegarde de session écraserait la mission préparée, et sa voix / son partage
// en direct n'ont rien à faire ici). On appelle directement ses fonctions globales : la mission lue dans le
// tlog est convertie en fichier QGC WPL 110, chargée par loadMissionFile, puis analysée (« Check waypoint
// winds » = vent Open-Meteo à l'heure de passage). Les résultats sont lus dans son état (`state.waypoints`).
import type { MissionItem } from './tlog/mavlink';
import type { BatteryType } from './windpath';

export interface EstimatePoint {
  /** numéro de l'élément dans la mission (= seq MAVLink, comme dans le tlog) */
  seq: number;
  name: string;
  lat: number;
  lon: number;
  /** distance cumulée le long de la mission prévue (km) */
  km: number;
  /** consommation cumulée estimée (mAh « mesurés » : ce que lit le pilote, sans l'énergie VTOL non mesurée) */
  cumMah: number;
  /** tension estimée au passage (dernier point : tension au repos après l'atterrissage) */
  v: number | null;
  eta: number;
  drop: boolean;
  windMs: number | null;
  /** direction d'où vient le vent prévu (°) et rafales prévues (m/s) */
  windDir: number | null;
  gust: number | null;
  /** libellé du point dans WindPath, altitude et phases (rapport joint au CRM) */
  label: string;
  alt: number | null;
  phases: string[];
  /** mAh et courant prévus sur le tronçon qui arrive à ce point */
  legMah: number | null;
  currentA: number | null;
  /** vitesses prévues sur le tronçon qui arrive à ce point (m/s) ; vitesse air − vitesse sol = vent de face prévu */
  groundSpeedMs: number | null;
  airSpeedMs: number | null;
}

export interface WindpathEstimate {
  points: EstimatePoint[];
  totalMah: number;
  totalKm: number;
  finalV: number | null;
  landingMinV: number | null;
  capacityMah: number | null;
  batteryType: BatteryType;
  payloadKg: number;
  cruiseSpeedMs: number | null;
  departureV: number | null;
  takeoffAt: number;
  computedAt: number;
  /** énergie VTOL non vue par le capteur de la batterie principale (calibration WindPath) */
  vtolUnmetered: { takeoff: number; landing: number };
  reserveFraction: number;
  failsafeV: number;
}

export interface EstimateRequest {
  mission: MissionItem[];
  takeoffAt: number;
  departureV: number | null;
  batteryType: BatteryType | null;
  capacityMah: number | null;
  payloadKg: number | null;
}

const MISSION_FILE = 'mission-tlog.waypoints';
const TIMEOUT_MS = 45000;

/** heure locale « AAAA-MM-JJTHH:MM » attendue par le champ takeoffTime de WindPath */
function localInput(t: number): string {
  const d = new Date(t);
  return new Date(t - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

/** mission du tlog → fichier QGC WPL 110 (format des fichiers .waypoints de Mission Planner) */
export function missionToWaypoints(mission: MissionItem[]): string {
  const lines = ['QGC WPL 110'];
  for (const m of [...mission].sort((a, b) => a.seq - b.seq)) {
    const p = m.params.map((x) => (Number.isFinite(x) ? x : 0));
    lines.push([m.seq, m.seq === 0 ? 1 : 0, m.frame, m.command, p[0], p[1], p[2], p[3], m.lat.toFixed(7), m.lon.toFixed(7), m.alt.toFixed(2), 1].join('\t'));
  }
  return lines.join('\n') + '\n';
}

/** signature d'une mission : une nouvelle estimation n'est lancée que si elle change */
export function missionSignature(mission: MissionItem[] | null | undefined): string {
  if (!mission?.length) return '';
  return mission.map((m) => `${m.seq}:${m.command}:${m.lat.toFixed(6)}:${m.lon.toFixed(6)}:${Math.round(m.alt)}:${m.params.map((x) => Math.round(x * 100)).join(',')}`).join('|');
}

type WpWindow = Window & { eval: (code: string) => unknown; loadMissionFile?: (f: File) => Promise<void>; playNotificationTone?: () => void };
interface WpWaypoint {
  sequence?: number; name?: string; lat: number; lon: number;
  etaTimestamp: number | null; cumulativeEstimatedMah: number | null; estimatedVoltage: number | null;
  estimatedLandingMinVoltage: number | null; dropPoint?: boolean; dropActionCount?: number;
  wind?: { speed?: number; direction?: number } | null;
  groundSpeed?: number | null; airSpeed?: number | null;
  altitude?: number | null; gust?: number | null; estimatedUsedMah?: number | null; estimatedCurrentA?: number | null;
}

const haversineKm = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

export class WindpathEngine {
  private frame: HTMLIFrameElement | null = null;
  private ready: Promise<WpWindow> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  private load(): Promise<WpWindow> {
    if (this.ready) return this.ready;
    this.ready = new Promise<WpWindow>((resolve, reject) => {
      const f = document.createElement('iframe');
      f.title = 'Moteur WindPath';
      f.setAttribute('aria-hidden', 'true');
      f.tabIndex = -1;
      // hors écran mais avec une vraie taille : Leaflet et les graphiques de WindPath s'initialisent normalement
      Object.assign(f.style, { position: 'fixed', left: '-12000px', top: '0', width: '1280px', height: '860px', border: '0', visibility: 'hidden', pointerEvents: 'none' });
      const timer = setTimeout(() => reject(new Error('WindPath ne s\'est pas chargé')), 30000);
      f.onload = () => {
        clearTimeout(timer);
        const w = f.contentWindow as WpWindow | null;
        if (!w || typeof w.loadMissionFile !== 'function') { reject(new Error('WindPath indisponible dans cette version de l\'application')); return; }
        // aucun son depuis l'iframe invisible (alertes de passage de WindPath)
        w.playNotificationTone = () => {};
        resolve(w);
      };
      f.src = new URL('./windpath/index.html', document.baseURI).href;
      document.body.appendChild(f);
      this.frame = f;
    });
    this.ready.catch(() => { this.ready = null; this.frame?.remove(); this.frame = null; });
    return this.ready;
  }

  /** une estimation à la fois (WindPath n'a qu'un état) */
  estimate(req: EstimateRequest): Promise<WindpathEstimate> {
    const run = this.queue.then(() => this.run(req), () => this.run(req));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async run(req: EstimateRequest): Promise<WindpathEstimate> {
    const w = await this.load();
    const g = <T>(expr: string) => w.eval(expr) as T;
    const els = g<Record<string, HTMLInputElement>>('elements');
    const set = (el: HTMLInputElement | HTMLSelectElement | undefined, value: string, evt: 'input' | 'change') => {
      if (!el || el.value === value) return;
      el.value = value;
      el.dispatchEvent(new Event(evt, { bubbles: true }));
    };
    const batteryType: BatteryType = req.batteryType ?? (g<string>('DEFAULT_BATTERY_TYPE') as BatteryType);
    set(els.batteryType, batteryType, 'change');
    if (req.capacityMah && req.capacityMah > 0) set(els.batteryCapacity, String(Math.round(req.capacityMah)), 'input');
    if (req.departureV != null && req.departureV >= 30 && req.departureV <= 51) set(els.departureVoltage, req.departureV.toFixed(2), 'input');
    if (req.payloadKg != null && req.payloadKg >= 0 && req.payloadKg <= 5) set(els.payloadWeight, String(req.payloadKg), 'change');
    set(els.takeoffTime, localInput(req.takeoffAt), 'change');

    await w.loadMissionFile!(new File([missionToWaypoints(req.mission)], MISSION_FILE, { type: 'text/plain' }));
    const st = g<{ waypoints: WpWaypoint[]; forecasts: unknown; missionName: string }>('state');
    if (!st.waypoints.length || st.missionName !== MISSION_FILE) throw new Error(els.message?.textContent || 'mission illisible par WindPath');

    els.analyzeButton.click();
    const t0 = Date.now();
    await new Promise<void>((resolve, reject) => {
      const poll = setInterval(() => {
        const overlay = g<{ loadingOverlay: HTMLElement }>('elements').loadingOverlay;
        const wps = st.waypoints;
        const done = wps.length > 0 && wps.every((p) => Number.isFinite(p.etaTimestamp)) && Number.isFinite(wps[wps.length - 1].cumulativeEstimatedMah);
        if (done && overlay.hidden) { clearInterval(poll); resolve(); return; }
        if (overlay.hidden && !st.forecasts && Date.now() - t0 > 1500) {
          clearInterval(poll);
          reject(new Error(`prévision de vent indisponible${els.message?.textContent ? ` (${els.message.textContent})` : ''}`));
          return;
        }
        if (Date.now() - t0 > TIMEOUT_MS) { clearInterval(poll); reject(new Error('délai dépassé pour la prévision de vent')); }
      }, 250);
    });

    const wps = st.waypoints;
    const fin = (v: number | null | undefined) => (Number.isFinite(v) ? (v as number) : null);
    const fnPhases = g<((w: WpWaypoint, i: number) => string[]) | null>('typeof waypointPhaseLabels === "function" ? waypointPhaseLabels : null');
    const fnNumber = g<((w: WpWaypoint, i: number) => string | number) | null>('typeof waypointNumber === "function" ? waypointNumber : null');
    let km = 0;
    const points: EstimatePoint[] = wps.map((p, i) => {
      if (i > 0) km += haversineKm(wps[i - 1], p);
      let phases: string[] = [];
      try { phases = fnPhases?.(p, i) ?? []; } catch { /* phases inconnues */ }
      let label = String(i);
      try { if (fnNumber) label = String(fnNumber(p, i)); } catch { /* numéro par défaut */ }
      return {
        label, phases,
        alt: fin(p.altitude),
        windDir: fin(p.wind?.direction),
        gust: fin(p.gust),
        legMah: fin(p.estimatedUsedMah),
        currentA: fin(p.estimatedCurrentA),
        seq: Number.isFinite(p.sequence) ? p.sequence! : i,
        name: p.name ?? `Point ${i}`,
        lat: p.lat, lon: p.lon, km,
        cumMah: p.cumulativeEstimatedMah ?? 0,
        v: p.estimatedVoltage,
        eta: p.etaTimestamp!,
        drop: Boolean(p.dropPoint || (p.dropActionCount ?? 0) > 0),
        windMs: Number.isFinite(p.wind?.speed) ? p.wind!.speed! : null,
        groundSpeedMs: Number.isFinite(p.groundSpeed) ? p.groundSpeed! : null,
        airSpeedMs: Number.isFinite(p.airSpeed) ? p.airSpeed! : null,
      };
    });
    const last = wps[wps.length - 1];
    const vtol = g<{ takeoff: number; landing: number }>('VTOL_UNMETERED_MAH');
    return {
      points,
      totalMah: last.cumulativeEstimatedMah ?? 0,
      totalKm: km,
      finalV: last.estimatedVoltage,
      landingMinV: last.estimatedLandingMinVoltage,
      capacityMah: Number(els.batteryCapacity.value) || null,
      batteryType,
      payloadKg: Number(els.payloadWeight.value),
      cruiseSpeedMs: Number(els.defaultCruiseSpeed?.value) || null,
      departureV: Number(els.departureVoltage.value) || null,
      takeoffAt: req.takeoffAt,
      computedAt: Date.now(),
      vtolUnmetered: { takeoff: vtol.takeoff, landing: vtol.landing },
      reserveFraction: g<number>('ROUTE_RESERVE_FRACTION'),
      failsafeV: g<number>('LOW_BATTERY_FAILSAFE_V'),
    };
  }

  /** tension prévue par la courbe de WindPath pour une consommation et un courant donnés (type de batterie de la dernière estimation) */
  voltageAt(usedMah: number, currentA: number | null): number | null {
    const w = this.frame?.contentWindow as WpWindow | null;
    if (!w) return null;
    try {
      const fn = w.eval('voltageForUsedMah') as (mah: number, dep: number | null, a: number | null) => { voltage: number | null };
      const dep = Number((w.eval('elements') as { departureVoltage: HTMLInputElement }).departureVoltage.value);
      const r = fn(usedMah, Number.isFinite(dep) ? dep : null, currentA ?? (w.eval('FLIGHT_REFERENCE') as { averageCurrentAmps: number }).averageCurrentAmps);
      return Number.isFinite(r.voltage) ? r.voltage : null;
    } catch { return null; }
  }

  /** tension mini de l'atterrissage VTOL si l'atterrissage commence après `landingStartMah` mAh */
  landingMinVoltage(landingStartMah: number): number | null {
    const w = this.frame?.contentWindow as WpWindow | null;
    if (!w) return null;
    try {
      const v = this.voltageAt(landingStartMah, null);
      const sag = (w.eval('landingVoltageSag') as (mah: number) => number)(landingStartMah);
      return v == null || !Number.isFinite(sag) ? null : v - sag;
    } catch { return null; }
  }

  dispose() {
    this.frame?.remove();
    this.frame = null;
    this.ready = null;
  }
}
