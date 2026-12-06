// Pièces communes des instruments analogiques : lunette, vis, verre, aiguilles, drapeaux, rouleaux de compteur.
// Tous les instruments sont dessinés dans un repère 200 × 200 centré en (100, 100) ; le cadran a un rayon de 88.
// Dessin générique inspiré des instruments d'aviation classiques (aucun modèle ni marque de fabricant).
import { useCallback, useRef } from 'react';
import type { ReactNode, Ref } from 'react';
import { Spring, drumPos, useXf } from './engine';
import type { Frame } from './engine';

export const INK = '#f1efe6';
export const FACE_R = 88;

/** dégradés, motifs et découpes partagés (une seule fois dans la page) */
export function AnalogDefs() {
  return (
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true" focusable="false">
      <defs>
        <radialGradient id="an-hole" cx="100" cy="100" r="104" gradientUnits="userSpaceOnUse">
          <stop offset="0.9" stopColor="#000" stopOpacity="0.85" />
          <stop offset="0.95" stopColor="#000" stopOpacity="0.45" />
          <stop offset="1" stopColor="#000" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="an-bezel" x1="0.15" y1="0.05" x2="0.85" y2="0.95">
          <stop offset="0" stopColor="#5d6066" />
          <stop offset="0.35" stopColor="#2a2c30" />
          <stop offset="0.7" stopColor="#141518" />
          <stop offset="1" stopColor="#050506" />
        </linearGradient>
        <linearGradient id="an-bezel-in" x1="0.85" y1="0.95" x2="0.15" y2="0.05">
          <stop offset="0" stopColor="#3b3d42" />
          <stop offset="0.5" stopColor="#151619" />
          <stop offset="1" stopColor="#020203" />
        </linearGradient>
        <radialGradient id="an-face" cx="0.45" cy="0.4" r="0.7">
          <stop offset="0" stopColor="#1d1e20" />
          <stop offset="1" stopColor="#0a0a0b" />
        </radialGradient>
        {/* ombre portée par la lunette sur le cadran (le cadran est en retrait) */}
        <radialGradient id="an-vignette" cx="100" cy="100" r="88" fx="104" fy="106" gradientUnits="userSpaceOnUse">
          <stop offset="0.8" stopColor="#000" stopOpacity="0" />
          <stop offset="0.94" stopColor="#000" stopOpacity="0.35" />
          <stop offset="1" stopColor="#000" stopOpacity="0.8" />
        </radialGradient>
        {/* reflet du verre : une fenêtre lointaine, en haut à gauche */}
        <linearGradient id="an-glare" x1="0" y1="0" x2="0.6" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.16" />
          <stop offset="0.55" stopColor="#fff" stopOpacity="0.03" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id="an-screw" cx="0.35" cy="0.3" r="0.8">
          <stop offset="0" stopColor="#9a9da3" />
          <stop offset="0.5" stopColor="#4b4e53" />
          <stop offset="1" stopColor="#151618" />
        </radialGradient>
        <radialGradient id="an-hub" cx="0.38" cy="0.32" r="0.75">
          <stop offset="0" stopColor="#4a4b4e" />
          <stop offset="0.6" stopColor="#151516" />
          <stop offset="1" stopColor="#000" />
        </radialGradient>
        <linearGradient id="an-drum-shade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#000" stopOpacity="0.85" />
          <stop offset="0.3" stopColor="#000" stopOpacity="0" />
          <stop offset="0.7" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.85" />
        </linearGradient>
        <linearGradient id="an-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#0d3f7a" />
          <stop offset="1" stopColor="#3f8fd6" />
        </linearGradient>
        <linearGradient id="an-ground" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#8a5a2b" />
          <stop offset="1" stopColor="#3f2611" />
        </linearGradient>
        <linearGradient id="an-tube" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f4f1e4" stopOpacity="0.95" />
          <stop offset="0.5" stopColor="#c9c5b5" stopOpacity="0.9" />
          <stop offset="1" stopColor="#8c897c" stopOpacity="0.95" />
        </linearGradient>
        <radialGradient id="an-ball" cx="0.35" cy="0.3" r="0.75">
          <stop offset="0" stopColor="#6b6b6b" />
          <stop offset="0.45" stopColor="#151515" />
          <stop offset="1" stopColor="#000" />
        </radialGradient>
        <linearGradient id="an-plane" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffd34d" />
          <stop offset="1" stopColor="#d98a00" />
        </linearGradient>
        <pattern id="an-stripes-red" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="10" height="10" fill="#f2f0ea" />
          <rect width="5" height="10" fill="#d0201b" />
        </pattern>
        <pattern id="an-stripes-amber" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="10" height="10" fill="#111" />
          <rect width="5" height="10" fill="#f0a020" />
        </pattern>
        <clipPath id="an-face-clip" clipPathUnits="userSpaceOnUse">
          <circle cx="100" cy="100" r={FACE_R} />
        </clipPath>
      </defs>
    </svg>
  );
}

const SCREWS: [number, number, number][] = [[13, 13, 18], [187, 13, 67], [13, 187, 112], [187, 187, 151]];

function Screw({ x, y, a }: { x: number; y: number; a: number }) {
  return (
    <g transform={`translate(${x} ${y}) rotate(${a})`}>
      <circle r="6.4" fill="#000" opacity="0.6" transform="translate(0.8 1.2)" />
      <circle r="6" fill="url(#an-screw)" stroke="#060606" strokeWidth="0.6" />
      <rect x="-4.6" y="-0.75" width="9.2" height="1.5" rx="0.6" fill="#0b0b0c" />
      <rect x="-0.75" y="-4.6" width="1.5" height="9.2" rx="0.6" fill="#0b0b0c" />
      <path d="M-4.4,-1.6 A4.8,4.8 0 0 1 -1.6,-4.4" stroke="#c9ccd1" strokeOpacity="0.35" strokeWidth="0.7" fill="none" />
    </g>
  );
}

/**
 * Boîtier d'un instrument, en trois couches empilées pour que le navigateur ne redessine que les pièces mobiles :
 *  - fond (fixe) : trou du panneau, lunette, cadran en retrait et ses inscriptions (face) ;
 *  - pièces mobiles (children) : aiguilles, sphère, rose, rouleaux, sur une couche composée à part ;
 *  - dessus : éléments fixes au-dessus des aiguilles (cover : maquette, index, drapeaux), ombre de la lunette,
 *    verre, boutons de réglage et vis.
 */
export function Instrument({ label, face, children, cover, over, small, noScrew = [] }: {
  label: string;
  face?: ReactNode;
  children?: ReactNode;
  cover?: ReactNode;
  /** hors du cadran (boutons de réglage) */
  over?: ReactNode;
  small?: boolean;
  /** coins sans vis (0 haut gauche, 1 haut droite, 2 bas gauche, 3 bas droite) : un bouton de réglage les remplace */
  noScrew?: number[];
}) {
  return (
    <div className={`an-inst${small ? ' is-small' : ''}`} role="img" aria-label={label}>
      <svg viewBox="0 0 200 200" className="an-layer" aria-hidden="true">
        <circle cx="100" cy="100" r="104" fill="url(#an-hole)" />
        <circle cx="100" cy="100" r="97" fill="url(#an-bezel)" />
        <circle cx="100" cy="100" r="92.5" fill="url(#an-bezel-in)" />
        <circle cx="100" cy="100" r="89.5" fill="#020202" />
        <g clipPath="url(#an-face-clip)">
          <circle cx="100" cy="100" r={FACE_R} fill="url(#an-face)" />
          {face}
        </g>
      </svg>
      <svg viewBox="0 0 200 200" className="an-layer is-live" aria-hidden="true">
        <g clipPath="url(#an-face-clip)">{children}</g>
      </svg>
      <svg viewBox="0 0 200 200" className="an-layer is-top" aria-hidden="true">
        <g clipPath="url(#an-face-clip)">
          {cover}
          <circle cx="100" cy="100" r={FACE_R} fill="url(#an-vignette)" />
        </g>
        {/* verre : reflet doux et liseré lumineux en haut à gauche */}
        <path d="M30,64 A76,76 0 0 1 132,26 A150,150 0 0 0 30,64 Z" fill="url(#an-glare)" />
        <path d="M20,100 A80,80 0 0 1 100,20" stroke="#fff" strokeOpacity="0.07" strokeWidth="1.2" fill="none" />
        {over}
        {!small && SCREWS.map(([x, y, a], i) => (noScrew.includes(i) ? null : <Screw key={`${x}-${y}`} x={x} y={y} a={a} />))}
      </svg>
    </div>
  );
}

/** aiguille (pointe vers midi au repos) et son ombre portée ; le moyeu est fixe */
export function Needle({ xf, len = 76, tail = 20, width = 3.4, color = INK, hub = 7, kind = 'lance' }: {
  xf: Ref<SVGGElement>;
  len?: number;
  tail?: number;
  width?: number;
  color?: string;
  hub?: number;
  kind?: 'lance' | 'baton' | 'sword';
}) {
  const w = width / 2;
  const tip = 100 - len;
  const body = kind === 'baton'
    ? `M${100 - w * 1.6},100 L${100 - w},${tip + 6} L100,${tip} L${100 + w},${tip + 6} L${100 + w * 1.6},100 Z`
    : kind === 'sword'
      ? `M${100 - w},100 L${100 - w * 1.5},${tip + 22} L100,${tip} L${100 + w * 1.5},${tip + 22} L${100 + w},100 Z`
      : `M${100 - w},100 L${100 - w},${tip + 14} L100,${tip} L${100 + w},${tip + 14} L${100 + w},100 Z`;
  const back = `M${100 - w - 0.8},100 L${100 - w - 1.6},${100 + tail} L${100 + w + 1.6},${100 + tail} L${100 + w + 0.8},100 Z`;
  return (
    <>
      <g transform="translate(2.2 3.2)" opacity="0.42">
        <g ref={xf}>
          <path d={body} fill="#000" />
          {tail > 0 && <path d={back} fill="#000" />}
        </g>
      </g>
      <g ref={xf}>
        {tail > 0 && <path d={back} fill="#1b1b1c" stroke="#000" strokeWidth="0.4" />}
        <path d={body} fill={color} stroke="#000" strokeOpacity="0.35" strokeWidth="0.4" />
      </g>
      {hub > 0 && (
        <>
          <circle cx="100" cy="100" r={hub} fill="url(#an-hub)" stroke="#000" strokeWidth="0.5" />
          <circle cx="100" cy="100" r={hub * 0.3} fill="#2a2a2c" />
        </>
      )}
    </>
  );
}

/** pilote d'une aiguille en rotation autour de (cx, cy) */
export function useNeedle(w = 6, z = 0.8, wrap = 0, cx = 100, cy = 100) {
  const [xf, setXf] = useXf();
  const spring = useRef(new Spring(w, z, wrap));
  const update = useCallback((angle: number | null | undefined, f: Frame) => {
    const a = spring.current.step(angle, f);
    if (Number.isFinite(a)) setXf(`rotate(${a.toFixed(2)} ${cx} ${cy})`);
    return a;
  }, [setXf, cx, cy]);
  return { xf, update, spring };
}

/** drapeau d'alarme (OFF rayé rouge, ou mode ambre) qui glisse depuis le bord du cadran */
export function Flag({ xf, x, y, w = 40, h = 17, text, kind = 'red' }: {
  xf: Ref<SVGGElement>;
  x: number;
  y: number;
  w?: number;
  h?: number;
  text: string;
  kind?: 'red' | 'amber';
}) {
  return (
    <g ref={xf} pointerEvents="none">
      <rect x={x + 1.5} y={y + 2} width={w} height={h} fill="#000" opacity="0.45" />
      <rect x={x} y={y} width={w} height={h} fill={`url(#an-stripes-${kind})`} stroke="#000" strokeWidth="0.8" />
      <rect x={x + w / 2 - text.length * 4.2 - 3} y={y + 2.5} width={text.length * 8.4 + 6} height={h - 5} fill={kind === 'red' ? '#d0201b' : '#111'} />
      <text x={x + w / 2} y={y + h / 2 + 4.2} textAnchor="middle" className="an-flag-text" fill={kind === 'red' ? '#fff' : '#f0a020'}>{text}</text>
    </g>
  );
}

/** pilote d'un drapeau : dx / dy = déplacement quand il est rentré */
export function useFlag(dx: number, dy = 0) {
  const [xf, setXf] = useXf();
  const spring = useRef(new Spring(9, 0.7));
  const update = useCallback((show: boolean, f: Frame) => {
    const p = spring.current.step(show ? 1 : 0, f);
    const k = 1 - Math.min(1, Math.max(0, p));
    setXf(`translate(${(dx * k).toFixed(2)} ${(dy * k).toFixed(2)})`);
  }, [setXf, dx, dy]);
  return { xf, update };
}

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];

/** compteur à rouleaux : chiffres blancs sur cylindres noirs, vus par une fenêtre */
export function Drum({ x, y, digits, cw = 10, h = 15, cols, size = 13, frame = true }: {
  x: number;
  y: number;
  digits: number;
  /** largeur d'un rouleau */
  cw?: number;
  h?: number;
  cols: Ref<SVGGElement>[];
  size?: number;
  frame?: boolean;
}) {
  const w = digits * cw;
  return (
    <g>
      {frame && <rect x={x - 2} y={y - 2} width={w + 4} height={h + 4} rx="1.5" fill="#050505" stroke="#3a3b3e" strokeWidth="0.8" />}
      <svg x={x} y={y} width={w} height={h} viewBox={`0 0 ${w} ${h}`} overflow="hidden">
        <rect width={w} height={h} fill="#0d0d0e" />
        {Array.from({ length: digits }, (_, i) => (
          <g key={i} ref={cols[digits - 1 - i]}>
            {DIGITS.map((d, k) => (
              <text key={k} x={i * cw + cw / 2} y={k * h + h / 2 + size * 0.36} textAnchor="middle" className="an-drum-text" style={{ fontSize: size }}>{d}</text>
            ))}
          </g>
        ))}
        {Array.from({ length: digits - 1 }, (_, i) => <line key={i} x1={(i + 1) * cw} x2={(i + 1) * cw} y1="0" y2={h} stroke="#000" strokeWidth="0.8" />)}
        <rect width={w} height={h} fill="url(#an-drum-shade)" />
      </svg>
    </g>
  );
}

/**
 * pilote d'un compteur : rouleau i = rang 10^(i + shift) de la valeur (le rang 0 tourne en continu).
 * w = 0 : pas de ressort (valeur déjà lissée par l'instrument).
 */
export function useDrum(digits: number, h = 15, w = 6, z = 1, shift = 0) {
  const refs = useRef<(SVGGElement | null)[]>([]);
  const cols = useRef(Array.from({ length: digits }, (_, i) => (el: SVGGElement | null) => { refs.current[i] = el; })).current;
  const spring = useRef(new Spring(w, z));
  const last = useRef<string[]>([]);
  const update = useCallback((value: number | null | undefined, f: Frame) => {
    const v = w > 0 ? spring.current.step(value, f) : value;
    if (v == null || !Number.isFinite(v)) return;
    for (let i = 0; i < digits; i++) {
      const el = refs.current[i];
      if (!el) continue;
      const xf = `translate(0 ${(-drumPos(v, i + shift) * h).toFixed(2)})`;
      if (last.current[i] !== xf) { last.current[i] = xf; el.setAttribute('transform', xf); }
    }
  }, [digits, h, w, shift]);
  return { cols, update };
}

/** vis de réglage (bouton moleté) posée en bas de la lunette */
export function Knob({ x, y, label }: { x: number; y: number; label?: string }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <circle r="11" fill="#000" opacity="0.5" transform="translate(1 1.6)" />
      <circle r="10.5" fill="url(#an-bezel)" stroke="#000" strokeWidth="0.6" />
      {Array.from({ length: 24 }, (_, i) => (
        <line key={i} x1="0" y1="-10.4" x2="0" y2="-8.2" stroke="#000" strokeOpacity="0.7" strokeWidth="0.8" transform={`rotate(${i * 15})`} />
      ))}
      <circle r="6.5" fill="url(#an-hub)" />
      {label && <text y="2.6" textAnchor="middle" className="an-knob-text">{label}</text>}
    </g>
  );
}
