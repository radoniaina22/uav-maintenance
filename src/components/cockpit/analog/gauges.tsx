// Petits cadrans (colonne de droite, comme les instruments moteur d'un tableau de bord) :
// tension, courant principal, radial / distance du home, gaz, vent, montre de bord.
import { useMemo, useRef } from 'react';
import { Drum, Flag, INK, Instrument, Needle, useDrum, useFlag, useNeedle } from './parts';
import { STALE_S, Spring, age, arcPath, deg, polar, rad, range, tickPath, useFrame, useText, useXf } from './engine';
import type { Frame } from './engine';
import { magneticDeclination } from '../../../lib/geomag';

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

// =====================================================================================================
// HOME : radial et distance depuis le home, en magnétique et en milles nautiques (ce qu'on annonce à la tour),
// à la manière d'un RMI couplé à un DME. Rose magnétique tournante, aiguille double vers le home (lue sur la rose,
// elle donne le QDM), fenêtres : radial (R), distance (NM), QDM. Le HSI, lui, reste en cap vrai comme Mission Planner.
const NM = 1852;
const POS_STALE_S = 5;

/** relèvement vrai (°) de a vers b, orthodromique */
function bearingDeg(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const p1 = rad(a.lat), p2 = rad(b.lat), dl = rad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const dp = rad(b.lat - a.lat), dl = rad(b.lon - a.lon);
  const h = Math.sin(dp / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dl / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** cap aéronautique sur trois chiffres, 360 pour le nord */
const deg3 = (v: number) => String(Math.round(((v % 360) + 360) % 360) || 360).padStart(3, '0');

/** radial / QDM magnétiques et distance (m) du drone par rapport au home ; déclinaison du WMM2025 au home */
export function homeVector(home: { lat: number; lon: number }, pos: { lat: number; lon: number }, declination: number) {
  const radialTrue = bearingDeg(home, pos);
  const radial = (radialTrue - declination + 360) % 360;
  return { radial, qdm: (radial + 180) % 360, dist: distanceM(home, pos) };
}

export function HomeGauge() {
  const [cardXf, setCard] = useXf();
  const needle = useNeedle(5, 0.9, 360);
  const hdg = useMemo(() => new Spring(8, 0.85, 360), []);
  const off = useFlag(0, 100);
  const [radTxt, setRad] = useText();
  const [distTxt, setDist] = useText();
  const [qdmTxt, setQdm] = useText();
  const dec = useRef<{ key: string; v: number } | null>(null);
  useFrame((f) => {
    const home = f.info.home;
    const p = f.feed.pos;
    if (home) {
      const key = `${home.lat.toFixed(4)},${home.lon.toFixed(4)}`;
      if (dec.current?.key !== key) dec.current = { key, v: magneticDeclination(home.lat, home.lon) };
    }
    const d = dec.current?.v ?? 0;
    const a = f.feed.att;
    // cap magnétique = cap vrai − déclinaison (déclinaison ouest négative : environ +19° à Ranomafana)
    const hm = a && age(f, a) <= STALE_S ? hdg.step((deg(a.yaw) - d + 360) % 360, f) : hdg.x;
    if (Number.isFinite(hm)) setCard(`rotate(${(-hm).toFixed(2)} 100 100)`);
    const ok = !!home && !!p && age(f, p) <= POS_STALE_S;
    if (ok) {
      const v = homeVector(home!, p!, d);
      if (Number.isFinite(hm)) needle.update(v.qdm - hm, f);
      setRad(`R${deg3(v.radial)}`);
      setQdm(`QDM ${deg3(v.qdm)}`);
      const nm = v.dist / NM;
      setDist(`${nm >= 100 ? Math.round(nm) : nm.toFixed(1).replace('.', ',')} NM`);
    } else {
      setRad('R---');
      setQdm('QDM ---');
      setDist('--,- NM');
    }
    off.update(!ok || !Number.isFinite(hm), f);
  });
  const card = useMemo(() => (
    <>
      <path d={tickPath(range(0, 350, 10).filter((v) => v % 30), 80, 86)} stroke={INK} strokeWidth="1.6" />
      <path d={tickPath(range(0, 330, 30), 73, 86)} stroke={INK} strokeWidth="3" />
      {[0, 90, 180, 270].map((v) => {
        const [x, y] = polar(v, 61);
        return (
          <text key={v} x={x} y={y + 7} textAnchor="middle" transform={`rotate(${v} ${x} ${y})`} className="an-num is-gauge">
            {({ 0: 'N', 90: 'E', 180: 'S', 270: 'W' } as Record<number, string>)[v]}
          </text>
        );
      })}
    </>
  ), []);
  const win = (y: number, w: number, h = 21) => <rect x={100 - w / 2} y={y} width={w} height={h} rx="2" fill="#0d0d0e" stroke="#3a3b3e" strokeWidth="1" />;
  return (
    <Instrument label="Radial et distance depuis le home (magnétique, milles nautiques)" small
      face={<text x="100" y="80" textAnchor="middle" className="an-label is-gauge">HOME MAG</text>}
      cover={(
        <>
          <path d="M100,15 L94,4 L106,4 Z" fill="#f08c1a" stroke="#000" strokeWidth="0.6" />
          {win(38, 62)}
          <text ref={radTxt} x="100" y="54.5" textAnchor="middle" className="an-window is-gauge">R---</text>
          {win(126, 72)}
          <text ref={distTxt} x="100" y="142.5" textAnchor="middle" className="an-window is-gauge">--,- NM</text>
          {win(151, 66, 18)}
          <text ref={qdmTxt} x="100" y="164.5" textAnchor="middle" className="an-window is-qdm">QDM ---</text>
          <Flag xf={off.xf} x={70} y={88} w={60} h={22} text="OFF" />
        </>
      )}>
      <g ref={cardXf}>{card}</g>
      {/* aiguille double (type RMI) : la pointe donne le QDM sur la rose, la queue le radial */}
      <g transform="translate(2 3)" opacity="0.4">
        <g ref={needle.xf}><path d="M100,18 L92,34 L108,34 Z M95,34 h3 v130 h-3 Z M102,34 h3 v130 h-3 Z" fill="#000" /></g>
      </g>
      <g ref={needle.xf}>
        <path d="M95.5,34 h3 v128 h-3 Z M101.5,34 h3 v128 h-3 Z M93,162 L100,154 L107,162 L107,172 L100,166 L93,172 Z" fill="#3c8ee8" stroke="#000" strokeWidth="0.6" />
        <path d="M100,18 L91,35 L109,35 Z" fill="#3c8ee8" stroke="#000" strokeWidth="0.6" />
      </g>
      <circle cx="100" cy="100" r="8" fill="url(#an-hub)" stroke="#000" strokeWidth="0.5" />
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
