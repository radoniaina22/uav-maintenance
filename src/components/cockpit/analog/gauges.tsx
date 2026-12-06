// Petits cadrans (colonne de droite, comme les instruments moteur d'un tableau de bord) :
// tension, courant principal, courant VTOL, gaz, vent, montre de bord.
import { useMemo } from 'react';
import { Drum, Flag, INK, Instrument, Needle, useDrum, useFlag, useNeedle } from './parts';
import { STALE_S, Spring, age, arcPath, polar, range, tickPath, useFrame, useText, useXf } from './engine';
import type { Frame } from './engine';

interface Band { from: number; to: number; color: string }

const GREEN = '#1f9d3a';
const AMBER = '#e9a21b';
const RED = '#d8261f';

/** cadran à secteur de 240° (de -120° à +120°) */
function ArcGauge({ label, title, unit, min, max, major, minor, bands = [], redline, value, numbers }: {
  label: string;
  title: string;
  unit: string;
  min: number;
  max: number;
  major: number;
  minor: number;
  bands?: Band[];
  redline?: number;
  /** valeur et horodatage (null = pas de donnée) */
  value: (f: Frame) => { v: number | null; t: number } | null;
  numbers?: number[];
}) {
  const ang = (v: number) => -120 + ((Math.min(max * 1.03, Math.max(min - (max - min) * 0.03, v)) - min) / (max - min)) * 240;
  const needle = useNeedle(6, 0.8);
  const off = useFlag(0, 100);
  useFrame((f) => {
    const x = value(f);
    needle.update(x && x.v != null ? ang(x.v) : null, f);
    off.update(age(f, x) > STALE_S, f);
  });
  const face = useMemo(() => (
    <>
      {bands.map((b) => <path key={`${b.from}-${b.color}`} d={arcPath(ang(b.from), ang(b.to), 80)} stroke={b.color} strokeWidth="9" fill="none" />)}
      {redline != null && <path d={tickPath([ang(redline)], 68, 88)} stroke={RED} strokeWidth="4.5" />}
      <path d={tickPath(range(min, max, minor).filter((v) => Math.abs((v - min) % major) > 1e-6 && Math.abs(((v - min) % major) - major) > 1e-6).map(ang), 77, 86)} stroke={INK} strokeWidth="2" />
      <path d={tickPath(range(min, max, major).map(ang), 70, 86)} stroke={INK} strokeWidth="3.6" />
      {(numbers ?? range(min, max, major)).map((v) => {
        const [x, y] = polar(ang(v), 55);
        return <text key={v} x={x} y={y + 7} textAnchor="middle" className="an-num is-gauge">{v}</text>;
      })}
      <text x="100" y="150" textAnchor="middle" className="an-title is-gauge">{title}</text>
      <text x="100" y="170" textAnchor="middle" className="an-unit is-gauge">{unit}</text>
    </>
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ), [min, max, major, minor, redline, title, unit]);
  return (
    <Instrument label={label} small face={face} cover={<Flag xf={off.xf} x={70} y={112} w={60} h={22} text="OFF" />}>
      <Needle xf={needle.xf} len={74} tail={16} width={5} hub={11} kind="sword" />
    </Instrument>
  );
}

export function VoltGauge({ lowVolt }: { lowVolt: number }) {
  return (
    <ArcGauge label="Voltmètre batterie principale" title="VOLTS" unit="V" min={36} max={52} major={4} minor={1}
      bands={[{ from: 36, to: lowVolt, color: RED }, { from: lowVolt, to: 42, color: AMBER }, { from: 42, to: 50.4, color: GREEN }]}
      redline={lowVolt}
      value={(f) => (f.feed.main ? { v: f.feed.main.v, t: f.feed.main.t } : null)} />
  );
}

export function MainCurrentGauge() {
  return (
    <ArcGauge label="Ampèremètre batterie principale" title="AMPS" unit="A" min={0} max={120} major={20} minor={5}
      value={(f) => (f.feed.main ? { v: f.feed.main.a, t: f.feed.main.t } : null)} />
  );
}

/** courant des moteurs de sustentation ; bande verte = vol stationnaire nominal (90-110 A mesurés) */
export function VtolCurrentGauge() {
  return (
    <ArcGauge label="Ampèremètre moteurs VTOL" title="VTOL AMPS" unit="A" min={0} max={160} major={40} minor={10}
      bands={[{ from: 90, to: 110, color: GREEN }]}
      value={(f) => (f.feed.vtol ? { v: f.feed.vtol.a, t: f.feed.vtol.t } : null)} />
  );
}

export function ThrottleGauge() {
  return (
    <ArcGauge label="Gaz du moteur de croisière" title="THROTTLE" unit="%" min={0} max={100} major={20} minor={5}
      value={(f) => (f.feed.hud ? { v: f.feed.hud.throttle, t: f.feed.hud.t } : null)} />
  );
}

/** vent estimé par le drone, relatif au nez : la flèche montre d'où il vient ; rouleaux = vitesse (m/s) */
export function WindGauge() {
  const [arrowXf, setArrow] = useXf();
  const dir = useMemo(() => new Spring(3, 1, 360), []);
  const spd = useDrum(2, 26, 3, 1);
  const off = useFlag(0, 60);
  useFrame((f) => {
    const w = f.feed.wind;
    const a = f.feed.att;
    const hdg = a ? ((a.yaw * 180) / Math.PI + 360) % 360 : f.feed.hud?.heading ?? null;
    if (w && hdg != null) {
      const r = dir.step(w.direction - hdg, f);
      setArrow(`rotate(${r.toFixed(2)} 100 100)`);
    }
    spd.update(w ? Math.max(0, w.speed) : null, f);
    off.update(age(f, w) > STALE_S * 2, f);
  });
  return (
    <Instrument label="Vent relatif" small cover={<Flag xf={off.xf} x={70} y={160} w={60} h={22} text="OFF" />}
      face={(
        <>
          <path d={tickPath(range(0, 330, 30), 74, 86)} stroke={INK} strokeWidth="3" />
          <path d={tickPath(range(0, 350, 10).filter((v) => v % 30), 80, 86)} stroke={INK} strokeWidth="1.6" />
          <text x="100" y="40" textAnchor="middle" className="an-label is-gauge">NOSE</text>
          <text x="100" y="64" textAnchor="middle" className="an-title is-gauge">WIND</text>
          <text x="100" y="140" textAnchor="middle" className="an-unit is-gauge">m/s</text>
        </>
      )}>
      <Drum x={78} y={87} digits={2} cw={22} h={26} size={24} cols={spd.cols} />
      <g transform="translate(2 3)" opacity="0.4"><g ref={arrowXf}><path d="M100,40 L92,16 L100,22 L108,16 Z" fill="#000" /></g></g>
      <g ref={arrowXf}><path d="M100,40 L92,16 L100,22 L108,16 Z" fill="#3c8ee8" stroke="#000" strokeWidth="0.8" /></g>
    </Instrument>
  );
}

const fmtChrono = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(r).padStart(2, '0')}`;
};

/** montre de bord à l'heure de Madagascar (UTC+3), trotteuse balayante, chrono du vol dans la fenêtre */
export function FlightClock() {
  const [hXf, setH] = useXf();
  const [mXf, setM] = useXf();
  const [sXf, setS] = useXf();
  const [chrono, setChrono] = useText();
  useFrame((f) => {
    const day = (((f.now / 1000 + 3 * 3600) % 86400) + 86400) % 86400;
    setH(`rotate(${(((day / 3600) % 12) * 30).toFixed(2)} 100 100)`);
    setM(`rotate(${(((day / 60) % 60) * 6).toFixed(2)} 100 100)`);
    setS(`rotate(${((day % 60) * 6).toFixed(2)} 100 100)`);
    const { takeoffAt, landedAt } = f.info;
    setChrono(takeoffAt ? fmtChrono((landedAt ?? f.now) - takeoffAt) : '--:--');
  });
  return (
    <Instrument label="Montre de bord" small
      face={(
        <>
          <path d={tickPath(range(0, 354, 6).filter((v) => v % 30), 80, 86)} stroke={INK} strokeWidth="1.6" />
          <path d={tickPath(range(0, 330, 30), 70, 86)} stroke={INK} strokeWidth="4" />
          {range(1, 12, 1).map((n) => {
            const [x, y] = polar(n * 30, 60);
            return <text key={n} x={x} y={y + 7} textAnchor="middle" className="an-num is-clock">{n}</text>;
          })}
          <rect x="70" y="116" width="60" height="20" rx="2" fill="#0d0d0e" stroke="#3a3b3e" strokeWidth="1" />
          <text x="100" y="148" textAnchor="middle" className="an-label is-gauge">FLT TIME</text>
          <text x="100" y="78" textAnchor="middle" className="an-label is-gauge">UTC+3</text>
        </>
      )}>
      <text ref={chrono} x="100" y="131" textAnchor="middle" className="an-window is-gauge">--:--</text>
      <Needle xf={hXf} len={44} tail={10} width={7} hub={0} kind="baton" />
      <Needle xf={mXf} len={70} tail={12} width={5} hub={0} kind="baton" />
      <Needle xf={sXf} len={78} tail={22} width={1.8} hub={9} color="#e8452c" />
    </Instrument>
  );
}
