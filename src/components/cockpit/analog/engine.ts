// Moteur d'animation des instruments analogiques.
// Une seule boucle requestAnimationFrame pour tout le tableau ; chaque instrument s'y inscrit (useFrame) et écrit
// directement les transformations SVG de ses aiguilles (aucun rendu React à chaque image).
// Lissage : la télémétrie arrive à 2-4 Hz ; chaque aiguille suit sa valeur avec un ressort amorti (inertie d'un
// équipage mobile réel), et l'attitude / le cap sont en plus extrapolés entre deux paquets avec les vitesses angulaires.
import { createContext, useCallback, useContext, useEffect, useRef } from 'react';
import type { InstrumentFeed } from '../../../lib/tlog/instruments';
import type { MissionItem } from '../../../lib/tlog/mavlink';
import type { PhaseId } from '../../../lib/tlog/flight';

/** contexte d'une image : lu par chaque instrument */
export interface Frame {
  /** horloge des paquets (ms) : heure du PC en direct, heure simulée en rejeu */
  now: number;
  /** pas de temps (s) pour les ressorts, accéléré en rejeu rapide */
  dt: number;
  feed: InstrumentFeed;
  info: AnalogInfo;
  /** préférence « réduire les animations » : ressorts sans dépassement */
  reduced: boolean;
}

/** état général fourni par la page (mis à jour à chaque rendu, 2 fois par seconde) */
export interface AnalogInfo {
  mode: string | null;
  phase: PhaseId;
  armed: boolean | null;
  /** vol stationnaire / décollage / atterrissage VTOL : anémomètre et coordinateur grisés */
  vtol: boolean;
  mission: MissionItem[] | null;
  wp: number | null;
  takeoffAt: number | null;
  landedAt: number | null;
  /** seuil de tension (failsafe batterie, V) */
  lowVolt: number;
  /** home : position à l'armement, sinon point 0 de la mission (le home pour ArduPilot) */
  home: { lat: number; lon: number } | null;
}

export interface AnalogSource {
  feed: () => InstrumentFeed;
  info: () => AnalogInfo;
  clock: () => number;
  /** vitesse du rejeu (1 en direct) */
  speed: () => number;
}

type FrameFn = (f: Frame) => void;
export const LoopContext = createContext<{ add(fn: FrameFn): () => void } | null>(null);

/** inscrit une fonction appelée à chaque image */
export function useFrame(fn: FrameFn) {
  const ref = useRef(fn);
  ref.current = fn;
  const loop = useContext(LoopContext);
  useEffect(() => loop?.add((f) => ref.current(f)), [loop]);
}

/** boucle d'animation du tableau ; en pause quand la fenêtre est masquée (rAF ne tourne plus) */
export function useAnimationLoop(src: AnalogSource) {
  const fns = useRef(new Set<FrameFn>());
  const add = useCallback((fn: FrameFn) => {
    fns.current.add(fn);
    return () => { fns.current.delete(fn); };
  }, []);
  const srcRef = useRef(src);
  srcRef.current = src;
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    let raf = 0;
    let last = performance.now();
    const tick = (ts: number) => {
      const s = srcRef.current;
      // pas réel limité (fenêtre revenue au premier plan : pas de saut), accéléré en rejeu rapide
      const real = Math.min(0.1, Math.max(0, (ts - last) / 1000));
      last = ts;
      const sp = s.speed();
      const f: Frame = { now: s.clock(), dt: real * Math.min(Number.isFinite(sp) ? sp : 20, 20), feed: s.feed(), info: s.info(), reduced: mq.matches };
      for (const fn of fns.current) fn(f);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return add;
}

/** âge (s) d'une donnée horodatée, Infinity si absente */
export const age = (f: Frame, x: { t: number } | null) => (x ? Math.max(0, (f.now - x.t) / 1000) : Infinity);

/** au-delà, l'instrument affiche son drapeau OFF */
export const STALE_S = 2;

/**
 * Ressort amorti du second ordre : la valeur affichée suit la consigne avec l'inertie d'une aiguille réelle.
 * w = pulsation propre (rad/s, plus grand = plus vif), z = amortissement (< 1 : léger dépassement), wrap = 360 pour un cap.
 */
export class Spring {
  x = NaN;
  v = 0;
  constructor(public w = 6, public z = 0.8, public wrap = 0) {}

  step(target: number | null | undefined, f: Frame): number {
    if (target == null || !Number.isFinite(target)) return this.x;
    if (!Number.isFinite(this.x)) {
      this.x = target;
      this.v = 0;
      return this.x;
    }
    const z = f.reduced ? Math.max(1, this.z) : this.z;
    let rem = f.dt;
    while (rem > 1e-6) {
      const h = Math.min(rem, 1 / 240);
      let d = target - this.x;
      if (this.wrap) d = ((((d + this.wrap / 2) % this.wrap) + this.wrap) % this.wrap) - this.wrap / 2;
      this.v += (this.w * this.w * d - 2 * z * this.w * this.v) * h;
      this.x += this.v * h;
      rem -= h;
    }
    if (this.wrap) this.x = ((this.x % this.wrap) + this.wrap) % this.wrap;
    return this.x;
  }
}

/** groupe(s) SVG dont on écrit la transformation à chaque image (aiguille + son ombre) */
export function useXf() {
  const els = useRef<SVGElement[]>([]);
  const last = useRef('');
  const ref = useCallback((el: SVGElement | null) => {
    if (el && !els.current.includes(el)) els.current.push(el);
  }, []);
  const set = useCallback((xf: string) => {
    if (xf === last.current) return;
    last.current = xf;
    for (const el of els.current) el.setAttribute('transform', xf);
  }, []);
  return [ref, set] as const;
}

/** texte mis à jour sans rendu React */
export function useText() {
  const el = useRef<SVGTextElement | null>(null);
  const last = useRef<string | null>(null);
  const set = useCallback((s: string) => {
    if (s === last.current || !el.current) return;
    last.current = s;
    el.current.textContent = s;
  }, []);
  return [el, set] as const;
}

/** attribut (opacité, visibilité…) mis à jour sans rendu React */
export function useAttr(name: string) {
  const el = useRef<SVGElement | null>(null);
  const last = useRef<string | null>(null);
  const set = useCallback((v: string) => {
    if (v === last.current || !el.current) return;
    last.current = v;
    el.current.setAttribute(name, v);
  }, [name]);
  return [el, set] as const;
}

// ---- géométrie ----
export const rad = (deg: number) => (deg * Math.PI) / 180;
export const deg = (r: number) => (r * 180) / Math.PI;
export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
/** point à l'angle a (degrés, sens horaire depuis midi) et au rayon r autour de (cx, cy) */
export const polar = (a: number, r: number, cx = 100, cy = 100): [number, number] => [cx + r * Math.sin(rad(a)), cy - r * Math.cos(rad(a))];
const f2 = (n: number) => Number(n.toFixed(2));

/** traits de graduation : un seul chemin pour toute une série */
export function tickPath(angles: number[], r1: number, r2: number, cx = 100, cy = 100) {
  return angles.map((a) => {
    const [x1, y1] = polar(a, r1, cx, cy);
    const [x2, y2] = polar(a, r2, cx, cy);
    return `M${f2(x1)},${f2(y1)}L${f2(x2)},${f2(y2)}`;
  }).join('');
}

/** arc de cercle (pour les plages colorées) */
export function arcPath(a1: number, a2: number, r: number, cx = 100, cy = 100) {
  const [x1, y1] = polar(a1, r, cx, cy);
  const [x2, y2] = polar(a2, r, cx, cy);
  const large = Math.abs(a2 - a1) > 180 ? 1 : 0;
  const sweep = a2 > a1 ? 1 : 0;
  return `M${f2(x1)},${f2(y1)}A${r},${r} 0 ${large} ${sweep} ${f2(x2)},${f2(y2)}`;
}

/** suite de valeurs de a à b par pas */
export const range = (a: number, b: number, step: number) => {
  const out: number[] = [];
  for (let v = a; v <= b + step / 1000; v += step) out.push(Number(v.toFixed(6)));
  return out;
};

/**
 * position d'un rouleau de compteur mécanique : le chiffre de rang i tourne pendant la dernière unité du rang
 * inférieur ; le rang 0 reste calé sur son chiffre et ne tourne que sur le dernier dixième (comme un compteur à croix
 * de Malte), pour rester lisible.
 */
export function drumPos(v: number, i: number): number {
  const x = Math.max(0, v);
  if (i === 0) {
    const n = Math.floor(x);
    const fr = x - n;
    const k = fr > 0.85 ? (fr - 0.85) / 0.15 : 0;
    return (n % 10) + k * k * (3 - 2 * k);
  }
  const p = 10 ** i;
  const d = Math.floor(x / p) % 10;
  const lower = x % p;
  return d + Math.max(0, lower - (p - 1));
}
