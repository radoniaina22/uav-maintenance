// Les six instruments de base (« six-pack ») : anémomètre, horizon artificiel, altimètre,
// coordinateur de virage, HSI, variomètre. Unités : m/s et m ; altitude AMSL.
import { useEffect, useMemo, useRef } from 'react';
import { Drum, Flag, INK, Instrument, Knob, Needle, useDrum, useFlag, useNeedle } from './parts';
import { STALE_S, Spring, age, arcPath, clamp, deg, polar, range, tickPath, useAttr, useFrame, useText, useXf } from './engine';
import type { Frame } from './engine';
import { qnhFrom } from '../../../lib/tlog/instruments';
import type { MissionItem } from '../../../lib/tlog/mavlink';

const fr1 = (v: number) => v.toFixed(1).replace('.', ',');
/** consignes de navigation récentes (NAV_CONTROLLER_OUTPUT n'est envoyé qu'en vol avion) */
const navFresh = (f: Frame) => age(f, f.feed.nav) < 3;

/** voile + drapeau ambre « VTOL » : instrument sans objet en vol stationnaire */
function useVtolVeil() {
  const flag = useFlag(0, -60);
  const [veil, setVeil] = useAttr('opacity');
  const s = useMemo(() => new Spring(6, 1), []);
  const update = (on: boolean, f: Frame) => {
    flag.update(on, f);
    const p = s.step(on ? 1 : 0, f);
    setVeil(Math.max(0, Math.min(1, p * 0.55)).toFixed(3));
  };
  const node = (
    <>
      <circle ref={veil as React.Ref<SVGCircleElement>} cx="100" cy="100" r="88" fill="#000" opacity="0" pointerEvents="none" />
      <Flag xf={flag.xf} x={72} y={22} w={56} h={17} text="VTOL" kind="amber" />
    </>
  );
  return { node, update };
}

// =====================================================================================================
// Anémomètre (m/s) : échelle comprimée sous 10 m/s comme sur un vrai badin, plages tirées des paramètres
// AIRSPEED_MIN / AIRSPEED_CRUISE / AIRSPEED_MAX du drone (pas des vitesses certifiées).
const asiAngle = (v: number) => (v <= 10 ? (Math.max(0, v) / 10) * 30 : 30 + ((Math.min(v, 42) - 10) / 30) * 300);

export function AirspeedIndicator({ min, cruise, max }: { min: number; cruise: number; max: number }) {
  const needle = useNeedle(7, 0.78);
  const bug = useNeedle(5, 1);
  const off = useFlag(-70, 0);
  const vtol = useVtolVeil();
  const gs = useDrum(2, 14, 5, 1);
  const [bugVis, setBugVis] = useAttr('opacity');
  useFrame((f) => {
    const h = f.feed.hud;
    const stale = age(f, h) > STALE_S;
    needle.update(h ? asiAngle(h.airspeed) : null, f);
    gs.update(h ? Math.max(0, h.groundspeed) : null, f);
    const nav = f.feed.nav;
    const showBug = !!(h && nav && navFresh(f) && !f.info.vtol);
    if (showBug) bug.update(asiAngle(h!.airspeed + nav!.aspdError), f);
    setBugVis(showBug ? '1' : '0');
    off.update(stale, f);
    vtol.update(f.info.vtol && !stale, f);
  });
  const face = useMemo(() => {
    const minor = range(11, 40, 1).filter((v) => v % 5);
    return (
      <>
        <path d={arcPath(asiAngle(min - 5), asiAngle(min), 82)} stroke="#e9a21b" strokeWidth="7" fill="none" />
        <path d={arcPath(asiAngle(min), asiAngle(max), 82)} stroke="#1f9d3a" strokeWidth="7" fill="none" />
        <path d={tickPath([asiAngle(max)], 72, 88)} stroke="#d8261f" strokeWidth="4" />
        <path d={tickPath(minor.map(asiAngle), 79, 86)} stroke={INK} strokeWidth="1.3" />
        <path d={tickPath([0, 5, 10, 15, 20, 25, 30, 35, 40].map(asiAngle), 74, 86)} stroke={INK} strokeWidth="2.4" />
        <path d={tickPath([2, 4, 6, 8].map(asiAngle), 80, 86)} stroke={INK} strokeWidth="1.2" />
        {/* vitesse de croisière : triangle bleu */}
        {(() => {
          const a = asiAngle(cruise);
          const [x1, y1] = polar(a, 70);
          const [x2, y2] = polar(a - 3, 63);
          const [x3, y3] = polar(a + 3, 63);
          return <path d={`M${x1},${y1}L${x2},${y2}L${x3},${y3}Z`} fill="#3c8ee8" />;
        })()}
        {[10, 15, 20, 25, 30, 35, 40].map((v) => {
          const [x, y] = polar(asiAngle(v), 61);
          return <text key={v} x={x} y={y + 6} textAnchor="middle" className={v % 10 ? 'an-num is-sm' : 'an-num'}>{v}</text>;
        })}
        <text x="100" y="66" textAnchor="middle" className="an-title">AIRSPEED</text>
        <text x="100" y="80" textAnchor="middle" className="an-unit">m/s</text>
        <text x="100" y="146" textAnchor="middle" className="an-label">GS m/s</text>
      </>
    );
  }, [min, cruise, max]);
  return (
    <Instrument label="Anémomètre" face={face} cover={<>{vtol.node}<Flag xf={off.xf} x={14} y={92} text="OFF" /></>}>
      <Drum x={92} y={122} digits={2} cw={8} h={14} size={12} cols={gs.cols} />
      <g ref={bugVis as React.Ref<SVGGElement>} opacity="0">
        <g ref={bug.xf}>
          <path d="M95,12 L105,12 L105,19 L100,23 L95,19 Z" fill="#f08c1a" stroke="#000" strokeWidth="0.6" />
        </g>
      </g>
      <Needle xf={needle.xf} len={80} tail={22} width={3.6} />
    </Instrument>
  );
}

// =====================================================================================================
// Horizon artificiel : sphère ciel / terre (tangage + roulis), carte de roulis avec index, échelle d'inclinaison
// fixe, maquette orange ; barres de directeur de vol (consignes nav_roll / nav_pitch du pilote automatique).
const K_PITCH = 2.5; // px par degré

export function AttitudeIndicator() {
  const [rollXf, setRoll] = useXf();
  const [pitchXf, setPitch] = useXf();
  const [fdXf, setFd] = useXf();
  const [fdVis, setFdVis] = useAttr('opacity');
  const roll = useMemo(() => new Spring(10, 0.85), []);
  const pitch = useMemo(() => new Spring(10, 0.85), []);
  const fdR = useMemo(() => new Spring(5, 1), []);
  const fdP = useMemo(() => new Spring(5, 1), []);
  const off = useFlag(-70, 0);
  useFrame((f) => {
    const a = f.feed.att;
    const ag = age(f, a);
    if (a) {
      // extrapolation entre deux paquets (4 Hz) avec les vitesses angulaires, limitée à 0,3 s
      const dt = Math.min(ag, 0.3);
      const phi = a.roll + a.rollRate * dt;
      const theta = a.pitch + (a.pitchRate * Math.cos(a.roll) - a.yawRate * Math.sin(a.roll)) * dt;
      const r = roll.step(deg(phi), f);
      const p = pitch.step(clamp(deg(theta), -40, 40), f);
      setRoll(`rotate(${(-r).toFixed(2)} 100 100)`);
      setPitch(`translate(0 ${(p * K_PITCH).toFixed(2)})`);
      const nav = f.feed.nav;
      const fd = !!nav && navFresh(f) && !f.info.vtol && ag < STALE_S;
      setFdVis(fd ? '1' : '0');
      if (fd) {
        const cr = fdR.step(clamp(nav!.navRoll - r, -30, 30), f);
        const cp = fdP.step(clamp(nav!.navPitch - p, -12, 12), f);
        setFd(`rotate(${(-cr).toFixed(2)} 100 100) translate(0 ${(-cp * K_PITCH).toFixed(2)})`);
      }
    }
    off.update(ag > STALE_S, f);
  });
  const sphere = useMemo(() => {
    const lines: JSX.Element[] = [];
    for (const d of range(-30, 30, 2.5)) {
      if (d === 0) continue;
      const y = 100 - d * K_PITCH;
      const w = d % 10 === 0 ? 34 : d % 5 === 0 ? 18 : 8;
      lines.push(<line key={d} x1={100 - w / 2} x2={100 + w / 2} y1={y} y2={y} stroke={INK} strokeWidth={d % 10 === 0 ? 1.6 : 1.1} />);
      if (d % 10 === 0) {
        lines.push(<text key={`l${d}`} x={100 - w / 2 - 4} y={y + 3.5} textAnchor="end" className="an-num is-xs">{Math.abs(d)}</text>);
        lines.push(<text key={`r${d}`} x={100 + w / 2 + 4} y={y + 3.5} textAnchor="start" className="an-num is-xs">{Math.abs(d)}</text>);
      }
    }
    return lines;
  }, []);
  const bankTicks = [-60, -30, 30, 60];
  return (
    <Instrument label="Horizon artificiel" over={<Knob x={100} y={186} label="◆" />} cover={(
      <>
        {/* échelle d'inclinaison fixe (boîtier) */}
        <path d={tickPath(bankTicks, 74, 88)} stroke={INK} strokeWidth="2.6" />
        <path d={tickPath([-20, -10, 10, 20], 79, 88)} stroke={INK} strokeWidth="1.6" />
        <path d={tickPath([-90, 90], 76, 88)} stroke={INK} strokeWidth="2.2" />
        {[-45, 45].map((a) => {
          const [x1, y1] = polar(a, 80);
          const [x2, y2] = polar(a - 2.5, 88);
          const [x3, y3] = polar(a + 2.5, 88);
          return <path key={a} d={`M${x1},${y1}L${x2},${y2}L${x3},${y3}Z`} fill={INK} />;
        })}
        <path d="M100,21 L95,12 L105,12 Z" fill="#f08c1a" stroke="#000" strokeWidth="0.6" />
        {/* maquette avion fixe */}
        <g filter="none">
          <path d="M100,100 L74,118 L68,118 L100,94 L132,118 L126,118 Z" fill="#000" opacity="0.35" transform="translate(1.5 2.5)" />
          <path d="M100,100 L74,118 L68,118 L100,94 L132,118 L126,118 Z" fill="url(#an-plane)" stroke="#5a3a00" strokeWidth="0.8" />
          <rect x="36" y="98" width="26" height="5" rx="1" fill="url(#an-plane)" stroke="#5a3a00" strokeWidth="0.8" />
          <rect x="138" y="98" width="26" height="5" rx="1" fill="url(#an-plane)" stroke="#5a3a00" strokeWidth="0.8" />
          <circle cx="100" cy="100" r="2.6" fill="#ffd34d" stroke="#5a3a00" strokeWidth="0.6" />
        </g>
        <Flag xf={off.xf} x={14} y={128} text="OFF" />
      </>
    )}>
      <clipPath id="an-ai-inner"><circle cx="100" cy="100" r="70" /></clipPath>
      <g ref={rollXf}>
        {/* couronne de roulis : demi-ciel / demi-terre, index blanc en haut */}
        <path d="M0,100 A100,100 0 0 1 200,100 Z" fill="#164e8e" />
        <path d="M0,100 A100,100 0 0 0 200,100 Z" fill="#5a3818" />
        <g clipPath="url(#an-ai-inner)">
          <g ref={pitchXf}>
            <rect x="-60" y="-200" width="320" height="300" fill="url(#an-sky)" />
            <rect x="-60" y="100" width="320" height="300" fill="url(#an-ground)" />
            {/* lignes de perspective du sol */}
            {[-60, -35, -15, 15, 35, 60].map((a) => <line key={a} x1="100" y1="100" x2={100 + Math.tan((a * Math.PI) / 180) * 120} y2="220" stroke="#d8c3a0" strokeOpacity="0.35" strokeWidth="1" />)}
            <line x1="-60" x2="260" y1="100" y2="100" stroke="#fff" strokeWidth="2.2" />
            {sphere}
          </g>
        </g>
        <circle cx="100" cy="100" r="70" fill="none" stroke="#000" strokeOpacity="0.5" strokeWidth="1.5" />
        <path d="M100,23 L95,31 L105,31 Z" fill={INK} stroke="#000" strokeWidth="0.6" />
      </g>
      {/* barres de directeur de vol (V inversé magenta) */}
      <g ref={fdVis as React.Ref<SVGGElement>} opacity="0">
        <g ref={fdXf}>
          <path d="M100,100 L58,116 L58,111 L100,95 L142,111 L142,116 Z" fill="#e04aa0" stroke="#000" strokeWidth="0.6" />
        </g>
      </g>
    </Instrument>
  );
}

// =====================================================================================================
// Altimètre AMSL (m), type compteur-aiguille : l'aiguille fait un tour en 100 m (chiffres = dizaines de mètres),
// les rouleaux affichent les centaines et les milliers. Fenêtre QNH (hPa) déduite de la pression statique.
export function Altimeter() {
  const [needleXf, setNeedle] = useXf();
  const alt = useMemo(() => new Spring(6, 0.82), []);
  const drum = useDrum(2, 16, 0, 1, 1);
  const off = useFlag(-70, 0);
  const [qnh, setQnh] = useText();
  const [hgt, setHgt] = useText();
  useFrame((f) => {
    const h = f.feed.hud;
    const p = f.feed.pos;
    // VFR_HUD (4 Hz) donne l'altitude AMSL ; extrapolée avec le taux de montée entre deux paquets
    const src = h ? { alt: h.alt + h.climb * Math.min(age(f, h), 0.5), t: h.t } : p ? { alt: p.alt, t: p.t } : null;
    // l'aiguille suit l'altitude lissée (pas de saut au passage 99 → 0) ; les rouleaux suivent la même valeur
    const a = alt.step(src?.alt, f);
    if (Number.isFinite(a)) {
      setNeedle(`rotate(${((((a % 100) + 100) % 100) * 3.6).toFixed(2)} 100 100)`);
      drum.update(a / 10, f);
    }
    const b = f.feed.baro;
    setQnh(b && src && age(f, b) < 10 ? String(Math.round(qnhFrom(b.pressAbs, src.alt))) : '----');
    setHgt(p && age(f, p) < 10 ? `${Math.round(p.relAlt)}` : '---');
    off.update(age(f, src) > STALE_S, f);
  });
  const face = useMemo(() => (
    <>
      <path d={tickPath(range(0, 98, 2).filter((v) => v % 10).map((v) => v * 3.6), 80, 87)} stroke={INK} strokeWidth="1.2" />
      <path d={tickPath(range(0, 90, 10).map((v) => v * 3.6), 72, 87)} stroke={INK} strokeWidth="2.6" />
      {range(0, 9, 1).map((n) => {
        const [x, y] = polar(n * 36, 60);
        return <text key={n} x={x} y={y + 7} textAnchor="middle" className="an-num is-lg">{n}</text>;
      })}
      <text x="100" y="62" textAnchor="middle" className="an-title">ALTITUDE</text>
      <text x="100" y="74" textAnchor="middle" className="an-unit">m AMSL</text>
      <text x="61" y="96" textAnchor="middle" className="an-label">×100 m</text>
      <text x="143" y="96" textAnchor="middle" className="an-label">QNH hPa</text>
      <text x="100" y="126" textAnchor="middle" className="an-label">HEIGHT m</text>
    </>
  ), []);
  return (
    <Instrument label="Altimètre" over={<Knob x={16} y={184} label="B" />} noScrew={[2]}
      face={(
        <>
          {face}
          <rect x="125" y="100" width="36" height="16" rx="1.5" fill="#0d0d0e" stroke="#3a3b3e" strokeWidth="0.8" />
          <rect x="80" y="129" width="40" height="15" rx="1.5" fill="#0d0d0e" stroke="#3a3b3e" strokeWidth="0.8" />
        </>
      )}
      cover={<Flag xf={off.xf} x={14} y={66} text="OFF" />}>
      <Drum x={52} y={100} digits={2} cw={9} h={16} size={14} cols={drum.cols} />
      <text ref={qnh} x="143" y="112.5" textAnchor="middle" className="an-window">----</text>
      <text ref={hgt} x="100" y="140.5" textAnchor="middle" className="an-window">---</text>
      <Needle xf={needleXf} len={80} tail={22} width={3.8} />
    </Instrument>
  );
}

// =====================================================================================================
// Coordinateur de virage : maquette vue de l'arrière (taux de virage), bille dans son tube (dérapage).
// Index de virage à 12 °/s (tour complet en 30 s), adapté au Tango 4 : ~13 °/s à 30° d'inclinaison et 24 m/s.
const TURN_INDEX = 12;

export function TurnCoordinator() {
  const [planeXf, setPlane] = useXf();
  const [ballXf, setBall] = useXf();
  const rate = useMemo(() => new Spring(5, 0.9), []);
  const ball = useMemo(() => new Spring(5, 0.75), []);
  const off = useFlag(-70, 0);
  const vtol = useVtolVeil();
  useFrame((f) => {
    const a = f.feed.att;
    const stale = age(f, a) > STALE_S;
    if (a) {
      // taux de virage terrestre (°/s) à partir des vitesses angulaires avion
      const psiDot = deg((a.pitchRate * Math.sin(a.roll) + a.yawRate * Math.cos(a.roll)) / Math.max(0.2, Math.cos(a.pitch)));
      const r = rate.step(clamp((psiDot / TURN_INDEX) * 20, -42, 42), f);
      setPlane(`rotate(${r.toFixed(2)} 100 100)`);
    }
    const imu = f.feed.imu;
    if (imu && age(f, imu) < STALE_S && imu.az !== 0) {
      const b = ball.step(clamp(deg(Math.atan2(-imu.ay, -imu.az)), -17, 17), f);
      const t = (b * 0.95 * Math.PI) / 180;
      setBall(`translate(${(110 * Math.sin(t)).toFixed(2)} ${(110 * Math.cos(t) - 110).toFixed(2)})`);
    }
    off.update(stale, f);
    vtol.update(f.info.vtol && !stale, f);
  });
  // tube : bas d'un cercle de centre (100, 23) et de rayon 110 (angles 161° à 199°)
  const tubeD = arcPath(161, 199, 110, 100, 23);
  return (
    <Instrument label="Coordinateur de virage"
      face={(
        <>
          <text x="100" y="44" textAnchor="middle" className="an-title">TURN COORDINATOR</text>
          <text x="100" y="56" textAnchor="middle" className="an-label">30 SEC TURN</text>
          {/* index : ailes à plat et virage à 12 °/s */}
          <path d={tickPath([270, 90], 74, 88)} stroke={INK} strokeWidth="3.4" />
          <path d={tickPath([250, 110], 74, 88)} stroke={INK} strokeWidth="3.4" />
          {(() => {
            const [xl, yl] = polar(250, 64);
            const [xr, yr] = polar(110, 64);
            return (
              <>
                <text x={xl} y={yl + 5} textAnchor="middle" className="an-num">L</text>
                <text x={xr} y={yr + 5} textAnchor="middle" className="an-num">R</text>
              </>
            );
          })()}
          {/* tube de l'inclinomètre et sa bille */}
          <path d={tubeD} stroke="#000" strokeWidth="17" fill="none" strokeLinecap="round" />
          <path d={tubeD} stroke="url(#an-tube)" strokeWidth="14" fill="none" strokeLinecap="round" />
          <text x="100" y="160" textAnchor="middle" className="an-label is-xs">NO PITCH INFORMATION</text>
        </>
      )}
      cover={(
        <>
          <line x1="92.6" x2="92.6" y1="125" y2="141" stroke="#000" strokeWidth="1.3" />
          <line x1="107.4" x2="107.4" y1="125" y2="141" stroke="#000" strokeWidth="1.3" />
          {vtol.node}
          <Flag xf={off.xf} x={14} y={66} text="OFF" />
        </>
      )}>
      <g transform="translate(100 133)">
        <g ref={ballXf}>
          <circle r="6.4" cx="0.8" cy="1.4" fill="#000" opacity="0.35" />
          <circle r="6.4" fill="url(#an-ball)" />
        </g>
      </g>
      {/* maquette vue de l'arrière */}
      <g transform="translate(1.8 2.8)" opacity="0.4"><g ref={planeXf}><PlaneRear fill="#000" /></g></g>
      <g ref={planeXf}><PlaneRear fill={INK} /></g>
    </Instrument>
  );
}

function PlaneRear({ fill }: { fill: string }) {
  return (
    <>
      <rect x="27" y="97.5" width="146" height="5" rx="2.5" fill={fill} />
      <circle cx="100" cy="100" r="9" fill={fill} />
      <rect x="98" y="84" width="4" height="10" rx="1.2" fill={fill} />
      <rect x="86" y="93.5" width="28" height="3" rx="1.5" fill={fill} />
      {fill !== '#000' && <circle cx="100" cy="100" r="3" fill="#1a1a1a" />}
    </>
  );
}

// =====================================================================================================
// HSI : rose des caps tournante (cap vrai, comme Mission Planner), flèche de route sur la branche de mission en
// cours, barre d'écart latéral (1 point = 25 m), repère de cap orange, fenêtres point visé / distance.
// Repère de cap : il suit le cap demandé par le pilote automatique (nav_bearing) tant que le pilote ne l'a pas réglé ;
// le bouton H le règle à la main (aide au pilotage manuel, rien n'est envoyé au drone).
const DOT_M = 25;

/** cap sélectionné au bouton H (°, vrai), null = suit le pilote automatique ; gardé quand on change d'onglet */
let selectedHdg: number | null = null;
const norm360 = (v: number) => ((v % 360) + 360) % 360;

interface Leg { course: number; xt: number; dist: number; seq: number }

function legOf(mission: MissionItem[] | null, wp: number | null, pos: { lat: number; lon: number } | null): Leg | null {
  if (!mission?.length || wp === null || !pos) return null;
  const pts = mission.filter((m) => m.lat || m.lon).sort((a, b) => a.seq - b.seq);
  const target = pts.find((m) => m.seq >= wp);
  if (!target) return null;
  const prev = [...pts].reverse().find((m) => m.seq < target.seq) ?? null;
  const cosLat = Math.cos((pos.lat * Math.PI) / 180);
  const xy = (p: { lat: number; lon: number }) => [p.lon * cosLat * 111320, p.lat * 110540] as const;
  const [tx, ty] = xy(target);
  const [px, py] = xy(pos);
  const dist = Math.hypot(tx - px, ty - py);
  if (!prev) return { course: (deg(Math.atan2(tx - px, ty - py)) + 360) % 360, xt: 0, dist, seq: target.seq };
  const [ax, ay] = xy(prev);
  const L = Math.hypot(tx - ax, ty - ay);
  if (L < 1) return { course: (deg(Math.atan2(tx - px, ty - py)) + 360) % 360, xt: 0, dist, seq: target.seq };
  const ux = (tx - ax) / L, uy = (ty - ay) / L;
  // écart latéral : positif = drone à droite de la route
  const xt = (px - ax) * uy - (py - ay) * ux;
  return { course: (deg(Math.atan2(ux, uy)) + 360) % 360, xt, dist, seq: target.seq };
}

/**
 * Bouton H du HSI (zone transparente posée sur le bouton dessiné) : molette ±1° (Maj ±10°), glisser pour tourner,
 * clic = caler sur le cap actuel, double-clic ou Échap = revenir au cap du pilote automatique.
 * Clavier : flèches ±1°, Page préc. / suiv. ±10°, Entrée = cap actuel, Échap = pilote automatique.
 */
function HeadingKnob({ heading, bug }: { heading: { current: number | null }; bug: { current: number | null } }) {
  const ref = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ x: number; y: number; acc: number; moved: boolean } | null>(null);
  const turn = (d: number) => {
    const from = selectedHdg ?? bug.current ?? heading.current;
    if (from == null || !Number.isFinite(from)) return;
    selectedHdg = norm360(Math.round(from) + d);
  };
  const sync = () => {
    if (heading.current != null && Number.isFinite(heading.current)) selectedHdg = norm360(Math.round(heading.current));
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let acc = 0;
    // écouteur non passif : la molette ne doit pas faire défiler la page
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // souris : un cran = 1 pas ; pavé tactile : petits déplacements cumulés
      acc += Math.abs(e.deltaY) >= 50 ? Math.sign(e.deltaY) * 25 : e.deltaY;
      const steps = Math.trunc(acc / 25);
      if (!steps) return;
      acc -= steps * 25;
      turn(-steps * (e.shiftKey ? 10 : 1));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <button ref={ref} type="button" className="an-knob-btn"
      aria-label="Bouton de réglage du repère de cap du HSI"
      title={'Repère de cap (orange) : molette ±1° (Maj ±10°), glisser pour tourner, clic = cap actuel, double-clic ou Échap = cap du pilote automatique. Aide au pilotage manuel : rien n’est envoyé au drone.'}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, y: e.clientY, acc: 0, moved: false };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        // vers la droite ou vers le haut = sens horaire ; 4 px par degré
        d.acc += (e.clientX - d.x) - (e.clientY - d.y);
        d.x = e.clientX; d.y = e.clientY;
        const steps = Math.trunc(d.acc / 4);
        if (steps) { d.moved = true; d.acc -= steps * 4; turn(steps); }
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        if (d && !d.moved) sync();
      }}
      onPointerCancel={() => { drag.current = null; }}
      onDoubleClick={() => { selectedHdg = null; }}
      onKeyDown={(e) => {
        const k: Record<string, number> = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 10, PageDown: -10 };
        if (k[e.key]) turn(k[e.key]);
        else if (e.key === 'Enter' || e.key === ' ') sync();
        else if (e.key === 'Escape' || e.key === 'Delete' || e.key === 'Backspace') selectedHdg = null;
        else return;
        e.preventDefault();
      }} />
  );
}

export function Hsi() {
  const [cardXf, setCard] = useXf();
  const [crsXf, setCrs] = useXf();
  const [cdiXf, setCdi] = useXf();
  const [bugXf, setBug] = useXf();
  const [navVis, setNavVis] = useAttr('opacity');
  const [bugVis, setBugVis] = useAttr('opacity');
  const hdg = useMemo(() => new Spring(8, 0.85, 360), []);
  const crs = useMemo(() => new Spring(5, 0.95, 360), []);
  const bug = useMemo(() => new Spring(5, 1, 360), []);
  const cdi = useMemo(() => new Spring(4, 1), []);
  const off = useFlag(-70, 0);
  const navFlag = useFlag(70, 0);
  const [wpTxt, setWp] = useText();
  const [distTxt, setDist] = useText();
  const [hdgTxt, setHdgTxt] = useText();
  const curHdg = useRef<number | null>(null);
  const curBug = useRef<number | null>(null);
  useFrame((f) => {
    const a = f.feed.att;
    const stale = age(f, a) > STALE_S;
    let h = hdg.x;
    if (a) {
      const dt = Math.min(age(f, a), 0.3);
      const psiDot = (a.pitchRate * Math.sin(a.roll) + a.yawRate * Math.cos(a.roll)) / Math.max(0.2, Math.cos(a.pitch));
      h = hdg.step((deg(a.yaw + psiDot * dt) + 360) % 360, f);
      setCard(`rotate(${(-h).toFixed(2)} 100 100)`);
    }
    const p = f.feed.pos;
    const auto = f.info.mode === 'AUTO';
    const leg = auto && p && age(f, p) < 10 ? legOf(f.info.mission, f.info.wp, p) : null;
    if (leg && Number.isFinite(h)) {
      const c = crs.step(leg.course, f);
      setCrs(`rotate(${(c - h).toFixed(2)} 100 100)`);
      const d = cdi.step(clamp((-leg.xt / DOT_M) * 18, -44, 44), f);
      setCdi(`translate(${d.toFixed(2)} 0)`);
      setWp(`WP ${leg.seq}`);
      setDist(leg.dist >= 10000 ? `${Math.round(leg.dist / 1000)} km` : leg.dist >= 1000 ? `${fr1(leg.dist / 1000)} km` : `${Math.round(leg.dist)} m`);
    } else {
      setWp('WP --');
      setDist('-- km');
    }
    setNavVis(leg ? '1' : '0.35');
    curHdg.current = stale ? null : h;
    const nav = f.feed.nav;
    const target = selectedHdg ?? (nav && navFresh(f) ? nav.navBearing : null);
    curBug.current = target;
    const showBug = target !== null && Number.isFinite(h);
    if (showBug) {
      const b = bug.step(target, f);
      setBug(`rotate(${(b - h).toFixed(2)} 100 100)`);
    }
    setBugVis(showBug ? '1' : '0');
    setHdgTxt(selectedHdg !== null ? String(Math.round(selectedHdg) || 360).padStart(3, '0') : 'AUTO');
    off.update(stale, f);
    navFlag.update(!leg, f);
  });
  const card = useMemo(() => {
    const labels: Record<number, string> = { 0: 'N', 90: 'E', 180: 'S', 270: 'O' };
    return (
      <>
        <path d={tickPath(range(0, 355, 5).filter((v) => v % 10), 81, 87)} stroke={INK} strokeWidth="1.1" />
        <path d={tickPath(range(0, 350, 10), 76, 87)} stroke={INK} strokeWidth="1.8" />
        {range(0, 330, 30).map((v) => {
          const [x, y] = polar(v, 66);
          return (
            <text key={v} x={x} y={y + 6} textAnchor="middle" transform={`rotate(${v} ${x} ${y})`}
              className={labels[v] ? 'an-num is-lg' : 'an-num'}>{labels[v] ?? String(v / 10)}</text>
          );
        })}
      </>
    );
  }, []);
  return (
    <div className="an-cell">
    <Instrument label="Indicateur de situation horizontale (HSI)" noScrew={[2, 3]}
      over={(
        <>
          {/* index fixes sur la lunette : ligne de foi et repères à 45° */}
          <path d="M100,15 L95,4 L105,4 Z" fill="#f08c1a" stroke="#000" strokeWidth="0.6" />
          {[45, 135, 225, 315].map((a) => {
            const [x1, y1] = polar(a, 87);
            const [x2, y2] = polar(a - 2.6, 96);
            const [x3, y3] = polar(a + 2.6, 96);
            return <path key={a} d={`M${x1},${y1}L${x2},${y2}L${x3},${y3}Z`} fill={INK} stroke="#000" strokeWidth="0.4" />;
          })}
          <Knob x={16} y={184} label="H" />
          <Knob x={184} y={184} label="C" />
          {/* cap sélectionné, sur la lunette au-dessus du bouton H */}
          <rect x="1" y="157" width="28" height="12" rx="1.5" fill="#0d0d0e" stroke="#3a3b3e" strokeWidth="0.8" />
          <text ref={hdgTxt} x="15" y="166" textAnchor="middle" className="an-window is-hdg">AUTO</text>
        </>
      )}
      cover={(
        <>
          {/* maquette avion fixe */}
          <path d="M100,86 L102.4,94 L102.4,100 L118,106 L118,109 L102.4,106 L102,116 L107,120 L107,122 L100,120.5 L93,122 L93,120 L98,116 L97.6,106 L82,109 L82,106 L97.6,100 L97.6,94 Z"
            fill="#000" opacity="0.4" transform="translate(1.5 2.5)" />
          <path d="M100,86 L102.4,94 L102.4,100 L118,106 L118,109 L102.4,106 L102,116 L107,120 L107,122 L100,120.5 L93,122 L93,120 L98,116 L97.6,106 L82,109 L82,106 L97.6,100 L97.6,94 Z"
            fill="#f08c1a" stroke="#000" strokeWidth="0.7" />
          <rect x="30" y="140" width="38" height="14" rx="1.5" fill="#0d0d0e" stroke="#3a3b3e" strokeWidth="0.8" />
          <text ref={wpTxt} x="49" y="150.5" textAnchor="middle" className="an-window is-sm">WP --</text>
          <rect x="132" y="140" width="40" height="14" rx="1.5" fill="#0d0d0e" stroke="#3a3b3e" strokeWidth="0.8" />
          <text ref={distTxt} x="152" y="150.5" textAnchor="middle" className="an-window is-sm">-- km</text>
          <Flag xf={off.xf} x={14} y={66} text="OFF" />
          <Flag xf={navFlag.xf} x={146} y={66} text="NAV" />
        </>
      )}>
      <g ref={cardXf}>{card}</g>
      {/* repère de cap demandé (orange), sur la rose */}
      <g ref={bugVis as React.Ref<SVGGElement>} opacity="0">
        <g ref={bugXf}><path d="M93,12 L107,12 L107,20 L102,20 L100,16 L98,20 L93,20 Z" fill="#f08c1a" stroke="#000" strokeWidth="0.6" /></g>
      </g>
      {/* flèche de route + barre d'écart latéral + points d'échelle */}
      <g ref={navVis as React.Ref<SVGGElement>} opacity="0.35">
        <g ref={crsXf}>
          {[-36, -18, 18, 36].map((x) => <circle key={x} cx={100 + x} cy="100" r="3" fill="none" stroke={INK} strokeWidth="1.3" />)}
          <path d="M98.4,52 L98.4,38 L94,38 L100,24 L106,38 L101.6,38 L101.6,52 Z" fill="#3fd06a" stroke="#000" strokeWidth="0.6" />
          <rect x="98.4" y="148" width="3.2" height="28" fill="#3fd06a" stroke="#000" strokeWidth="0.6" />
          <path d="M100,62 L94,72 L106,72 Z" fill={INK} opacity="0.9" />
          <g ref={cdiXf}><rect x="98.2" y="56" width="3.6" height="88" fill="#3fd06a" stroke="#000" strokeWidth="0.6" /></g>
        </g>
      </g>
    </Instrument>
    <HeadingKnob heading={curHdg} bug={curBug} />
    </div>
  );
}

// =====================================================================================================
// Variomètre (m/s) : zéro à 9 h, échelle dilatée près de zéro, aiguille volontairement amortie (comme un vrai).
const vsiAngle = (v: number) => {
  const a = Math.abs(v);
  const g = a <= 2 ? a * 40 : 80 + (Math.min(a, 6.2) - 2) * 22.5;
  return 270 + Math.sign(v) * g;
};

export function VerticalSpeed() {
  const needle = useNeedle(3.2, 0.95);
  const off = useFlag(70, 0);
  useFrame((f) => {
    const h = f.feed.hud;
    needle.update(h ? vsiAngle(h.climb) : null, f);
    off.update(age(f, h) > STALE_S, f);
  });
  const face = useMemo(() => {
    const minor = [...range(-2, 2, 0.5), 3, 5, -3, -5].filter((v) => v % 1 !== 0 || Math.abs(v) === 3 || Math.abs(v) === 5);
    const major = [-6, -4, -2, -1, 0, 1, 2, 4, 6];
    return (
      <>
        <path d={tickPath(minor.map(vsiAngle), 80, 87)} stroke={INK} strokeWidth="1.3" />
        <path d={tickPath(major.map(vsiAngle), 72, 87)} stroke={INK} strokeWidth="2.6" />
        {[0, 1, 2, 4].flatMap((v) => (v === 0 ? [0] : [v, -v])).map((v) => {
          const [x, y] = polar(vsiAngle(v), 60);
          return <text key={v} x={x} y={y + 6} textAnchor="middle" className="an-num">{Math.abs(v)}</text>;
        })}
        <text x="160" y="106" textAnchor="middle" className="an-num">6</text>
        <text x="116" y="68" textAnchor="middle" className="an-label">▲ UP</text>
        <text x="116" y="138" textAnchor="middle" className="an-label">▼ DOWN</text>
        <text x="128" y="90" textAnchor="middle" className="an-title">VERTICAL</text>
        <text x="128" y="101" textAnchor="middle" className="an-title">SPEED</text>
        <text x="128" y="115" textAnchor="middle" className="an-unit">m/s</text>
      </>
    );
  }, []);
  return (
    <Instrument label="Variomètre" face={face} cover={<Flag xf={off.xf} x={146} y={128} text="OFF" />}>
      <Needle xf={needle.xf} len={80} tail={22} width={3.6} />
    </Instrument>
  );
}
