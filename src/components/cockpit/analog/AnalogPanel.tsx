// Onglet « Instruments » de Pilotage : tableau de bord analogique (reproduction réaliste d'instruments d'avion)
// alimenté par le flux MAVLink de Mission Planner. Six instruments de base, instruments « moteur » à droite,
// panneau de voyants au-dessus. Les aiguilles sont animées hors React (voir engine.ts).
import { memo, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { LoopContext, STALE_S, useAnimationLoop } from './engine';
import type { AnalogSource } from './engine';
import { AnalogDefs } from './parts';
import { AirspeedIndicator, Altimeter, AttitudeIndicator, Hsi, TurnCoordinator, VerticalSpeed } from './sixpack';
import { FlightClock, MainCurrentGauge, ThrottleGauge, VoltGauge, VtolCurrentGauge, WindGauge } from './gauges';
import { WEATHER_LIMITS } from '../../../lib/dashboard';
import type { HealthAlert } from '../../../lib/tlog/health';
import './analog.css';

type LampColor = 'red' | 'amber' | 'green' | 'white';
interface Lamp { key: string; text: string; color: LampColor; on: boolean; title: string }

const Instruments = memo(function Instruments({ min, cruise, max, lowVolt }: { min: number; cruise: number; max: number; lowVolt: number }) {
  return (
    <div className="an-layout">
      <div className="an-six">
        <AirspeedIndicator min={min} cruise={cruise} max={max} />
        <AttitudeIndicator />
        <Altimeter />
        <TurnCoordinator />
        <Hsi />
        <VerticalSpeed />
      </div>
      <div className="an-side">
        <VoltGauge lowVolt={lowVolt} />
        <MainCurrentGauge />
        <VtolCurrentGauge />
        <ThrottleGauge />
        <WindGauge />
        <FlightClock />
      </div>
    </div>
  );
});

export function AnalogPanel({ src, strip, linkLost, testMode, health }: {
  /** accès aux données (objet stable : lu à chaque image) */
  src: AnalogSource;
  strip: ReactNode;
  linkLost: boolean;
  testMode: boolean;
  /** alertes santé en cours (vibrations, EKF, moteurs VTOL) */
  health: HealthAlert[];
}) {
  const add = useAnimationLoop(src);
  const loop = useMemo(() => ({ add }), [add]);
  const [test, setTest] = useState(false);

  // voyants : recalculés à chaque rendu de la page (2 fois par seconde)
  const feed = src.feed();
  const info = src.info();
  const now = src.clock();
  const fresh = (x: { t: number } | null, s = STALE_S) => !!x && (now - x.t) / 1000 < s;
  const asp = feed.airspeed;
  const v = feed.main?.v ?? null;
  const flying = !!info.armed && info.takeoffAt != null && info.landedAt == null;
  const gpsBad = !fresh(feed.gps, 5) || feed.gps!.fixType < 3 || feed.gps!.satellites < 6;
  const windSpd = fresh(feed.wind, 5) ? feed.wind!.speed : null;
  const lowSpeed = flying && !info.vtol && fresh(feed.hud) && feed.hud!.airspeed < asp.airspeedMin - 2;
  const ret = info.mode === 'RTL' || info.mode === 'QRTL' || info.mode === 'QLAND';
  const hl = (...kinds: string[]) => {
    const a = health.filter((x) => kinds.includes(x.kind));
    return { on: a.length > 0, color: (a.some((x) => x.level === 'danger') ? 'red' : 'amber') as LampColor };
  };
  const lamps: Lamp[] = [
    { key: 'liaison', text: 'LINK', color: 'red', on: linkLost, title: 'Plus de télémétrie depuis plus de 5 s' },
    { key: 'tension', text: 'LOW VOLT', color: v != null && v < info.lowVolt ? 'red' : 'amber', on: !!info.armed && v != null && v < info.lowVolt + 2, title: `Tension batterie sous ${info.lowVolt + 2} V (ambre) ou sous le seuil de sécurité de ${info.lowVolt} V (rouge)` },
    { key: 'gps', text: 'GPS', color: 'amber', on: gpsBad && feed.gps !== null, title: 'Fix GPS absent ou moins de 6 satellites' },
    { key: 'vitesse', text: 'LOW SPEED', color: 'amber', on: lowSpeed, title: `Vitesse air sous ${asp.airspeedMin - 2} m/s en vol avion` },
    { key: 'vent', text: 'HIGH WIND', color: windSpd != null && windSpd > WEATHER_LIMITS.gustMax ? 'red' : 'amber', on: windSpd != null && windSpd > WEATHER_LIMITS.windMax, title: `Vent mesuré par le drone au-dessus de ${WEATHER_LIMITS.windMax} m/s` },
    { key: 'vibe', text: 'VIBE', ...hl('vibration', 'saturation'), title: 'Vibrations élevées ou saturation de l’accéléromètre (onglet Santé)' },
    { key: 'ekf', text: 'EKF', ...hl('ekf'), title: 'Estimateur de navigation dégradé (onglet Santé)' },
    { key: 'moteurs', text: 'VTOL MOTOR', ...hl('bras', 'moteurs'), title: 'Moteurs VTOL déséquilibrés ou inhabituels (onglet Santé)' },
    { key: 'retour', text: 'RTL', color: 'amber', on: ret, title: 'Mode RTL / QRTL / QLAND' },
    { key: 'vtol', text: 'VTOL', color: 'green', on: info.vtol, title: 'Phase VTOL : anémomètre et coordinateur sans objet' },
    { key: 'arme', text: 'ARMED', color: 'green', on: !!info.armed, title: 'Moteurs armés' },
    { key: 'mode', text: info.mode ?? 'MODE', color: 'white', on: info.mode != null, title: 'Mode de vol' },
    { key: 'essai', text: 'TEST MODE', color: 'amber', on: testMode, title: "Mode essai : rien n'est enregistré" },
  ];

  return (
    <main className="an">
      <div className="ck-tw-strip">{strip}</div>
      <div className="an-panel">
        <AnalogDefs />
        <div className="an-annun" role="status" aria-label="Voyants">
          {lamps.map((l) => (
            <span key={l.key} className={`an-lamp is-${l.color}${l.on || test ? ' is-on' : ''}`} title={l.title}>{l.text}</span>
          ))}
          <button type="button" className="an-test" title="Maintenir pour tester les voyants"
            onPointerDown={() => setTest(true)} onPointerUp={() => setTest(false)} onPointerLeave={() => setTest(false)}>TEST</button>
        </div>
        <div className="an-stage">
          <LoopContext.Provider value={loop}>
            <Instruments min={asp.airspeedMin} cruise={asp.airspeedCruise} max={asp.airspeedMax} lowVolt={info.lowVolt} />
          </LoopContext.Provider>
        </div>
      </div>
    </main>
  );
}
