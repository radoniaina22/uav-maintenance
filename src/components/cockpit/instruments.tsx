// Instruments de la vue cockpit (page Pilotage) : SVG maison, transitions CSS discrètes.
// Code couleur constant sur tout l'écran : réel = cyan (trait plein), estimation WindPath = magenta (tirets),
// projection = cyan en pointillés ; vert / ambre / rouge = état (toujours accompagné d'un texte).
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

export const CK = {
  real: '#14a9dd',
  est: '#e0569b',
  ok: '#35d07f',
  warn: '#f5a623',
  danger: '#ff4d4f',
  drop: '#ff7a2f',
  dim: '#5f7391',
  line: 'rgba(120, 170, 255, 0.14)',
  text: '#dce8ff',
};
export type CkLevel = 'ok' | 'warn' | 'danger';
export const levelColor = (l: CkLevel | null | undefined) => (l === 'danger' ? CK.danger : l === 'warn' ? CK.warn : l === 'ok' ? CK.ok : CK.text);

const nf = (v: number, d = 0) => new Intl.NumberFormat('fr-FR', { maximumFractionDigits: d, minimumFractionDigits: d }).format(v);
export const num = nf;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** valeur affichée qui glisse vers la nouvelle (compteurs qui « roulent ») */
export function useTween(target: number | null | undefined, ms = 450): number | null {
  const [shown, setShown] = useState<number | null>(target ?? null);
  const from = useRef<number | null>(target ?? null);
  const raf = useRef(0);
  useEffect(() => {
    if (target == null || !Number.isFinite(target)) { setShown(null); from.current = null; return; }
    const start = from.current;
    if (start == null || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) { setShown(target); from.current = target; return; }
    const t0 = performance.now();
    cancelAnimationFrame(raf.current);
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms);
      const e = 1 - (1 - k) ** 3;
      const v = start + (target - start) * e;
      from.current = v;
      setShown(v);
      if (k < 1) raf.current = requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf.current);
  }, [target, ms]);
  return shown;
}

/** taille réelle d'un conteneur (graphiques et bande de route en pixels) */
export function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 600, h: 200 });
  useLayoutEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.max(200, Math.floor(e.contentRect.width)), h: Math.max(80, Math.floor(e.contentRect.height)) }));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

export function Panel({ title, led, className = '', style, children, right }: { title?: string; led?: CkLevel | 'info' | null; className?: string; style?: React.CSSProperties; children: ReactNode; right?: ReactNode }) {
  return (
    <section className={`ck-panel${led ? ` is-led-${led}` : ''} ${className}`} style={style}>
      {title && (
        <header className="ck-panel-head">
          <span className={`ck-led is-${led ?? 'off'}`} />
          <span className="ck-panel-title">{title}</span>
          {right && <span className="ck-panel-right">{right}</span>}
        </header>
      )}
      {children}
    </section>
  );
}

/** Afficheur numérique : libellé, valeur (glissante), unité */
export function Readout({ label, value, digits = 0, unit, text, sub, level, size = 'md' }: {
  label: string; value?: number | null; digits?: number; unit?: string; text?: string; sub?: ReactNode; level?: CkLevel | null; size?: 'sm' | 'md' | 'lg';
}) {
  const v = useTween(value ?? null);
  return (
    <div className={`ck-readout is-${size}${level ? ` lvl-${level}` : ''}`}>
      <span className="ck-readout-label">{label}</span>
      <span className="ck-readout-value">
        {text ?? (v == null ? '—' : nf(v, digits))}
        {unit && (text != null || v != null) && <small>{unit}</small>}
      </span>
      {sub && <span className="ck-readout-sub">{sub}</span>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Jauge d'énergie (anneau 270°) : utilisé, projection à l'atterrissage, estimation, réserve

const ARC0 = 135, SWEEP = 270;
function arcPath(cx: number, cy: number, r: number) {
  const p = (deg: number) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)];
  const [x1, y1] = p(ARC0), [x2, y2] = p(ARC0 + SWEEP);
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 1 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}
const seg = (a: number, b: number) => ({ strokeDasharray: `${Math.max(0, (b - a) * 100)} 200`, strokeDashoffset: -a * 100 });

export function EnergyRing({ capacity, usedNow, projected, estimated, reserveFrom, remainingPct, marginPct, level, landed }: {
  capacity: number | null;
  /** mAh utilisés maintenant (principale + VTOL) */
  usedNow: number | null;
  /** mAh à l'atterrissage (projection) */
  projected: number | null;
  /** mAh prévus par WindPath (avec VTOL) */
  estimated: number | null;
  /** début de la réserve (mAh) */
  reserveFrom: number | null;
  remainingPct: number | null;
  marginPct: number | null;
  level: CkLevel | null;
  landed: boolean;
}) {
  const f = (v: number | null) => (v == null || !capacity ? null : clamp(v / capacity, 0, 1));
  const u = f(usedNow) ?? 0, p = f(projected), e = f(estimated), r = f(reserveFrom);
  const rem = useTween(remainingPct);
  const d = arcPath(150, 150, 118);
  const dOut = arcPath(150, 150, 136);
  const tick = (k: number, r1: number, r2: number) => {
    const a = ((ARC0 + SWEEP * k) * Math.PI) / 180;
    return { x1: 150 + r1 * Math.cos(a), y1: 150 + r1 * Math.sin(a), x2: 150 + r2 * Math.cos(a), y2: 150 + r2 * Math.sin(a) };
  };
  const col = levelColor(level);
  return (
    <div className="ck-ring">
      <div className="ck-ring-dial">
      <svg viewBox="0 0 300 300" role="img" aria-label={`Énergie : ${remainingPct != null ? Math.round(remainingPct) : '—'} % restant à l'atterrissage`}>
        {/* graduations tous les 10 % */}
        {Array.from({ length: 11 }, (_, i) => <line key={i} {...tick(i / 10, 96, i % 5 === 0 ? 106 : 102)} stroke={CK.dim} strokeWidth={i % 5 === 0 ? 2 : 1} />)}
        <path d={d} pathLength={100} className="ck-ring-track" />
        {r != null && <path d={dOut} pathLength={100} className="ck-ring-reserve" style={seg(r, 1)} />}
        {p != null && p > u && <path d={d} pathLength={100} className="ck-ring-proj" style={seg(u, p)} />}
        <path d={d} pathLength={100} className="ck-ring-used" style={seg(0, u)} />
        {e != null && <line {...tick(e, 100, 146)} stroke={CK.est} strokeWidth={3} strokeLinecap="round" />}
        {p != null && <line {...tick(p, 104, 132)} stroke={CK.real} strokeWidth={2} strokeDasharray="2 3" />}
      </svg>
      <div className="ck-ring-center">
        <span className="ck-ring-label">{landed ? 'Restant à l\'arrivée' : 'Restant à l\'atterrissage'}</span>
        <span className="ck-ring-value" style={{ color: col }}>{rem == null ? '—' : nf(rem)}<small>%</small></span>
        <span className="ck-ring-sub">{marginPct != null ? `marge ${nf(marginPct)} % après réserve` : 'capacité du pack inconnue'}</span>
      </div>
      </div>
      <div className="ck-ring-legend">
        <span><i style={{ background: CK.real }} />utilisé {usedNow != null ? nf(usedNow) : '—'} mAh</span>
        <span><i className="is-dotted" style={{ color: CK.real }} />projeté {projected != null ? nf(projected) : '—'}</span>
        <span><i style={{ background: CK.est }} />prévu {estimated != null ? nf(estimated) : '—'}</span>
        <span><i style={{ background: CK.warn, opacity: 0.6 }} />réserve</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Budget batterie prévu par WindPath (comme son encart « Route battery budget ») : croisière + VTOL,
// réserve, part libre du pack ; après l'atterrissage, repère du réel (cyan)

export function BudgetBar({ capacity, cruiseMah, vtolMah, reserveFraction, realMah }: {
  capacity: number | null; cruiseMah: number; vtolMah: number; reserveFraction: number; realMah?: number | null;
}) {
  const total = cruiseMah + vtolMah;
  const reserve = total * reserveFraction;
  const withReserve = total + reserve;
  const pct = (x: number) => (capacity ? (x / capacity) * 100 : null);
  const usedPct = pct(total), reservePct = pct(reserve), freePct = capacity ? (1 - withReserve / capacity) * 100 : null;
  const realPct = realMah != null ? pct(realMah) : null;
  const level: CkLevel | null = freePct == null ? null : freePct < 0 ? 'danger' : freePct < 10 ? 'warn' : 'ok';
  const w = (x: number | null) => `${Math.max(0, Math.min(100, x ?? 0))}%`;
  return (
    <div className="ck-budget">
      <div className="ck-budget-head" title={`${nf(cruiseMah)} mAh + ${nf(vtolMah)} mAh VTOL = ${nf(total)} mAh, + réserve ${nf(reserve)} mAh${capacity ? ` : ${nf(pct(withReserve)!, 1)} % du pack` : ''}`}>
        <span className="ck-readout-label">Budget prévu</span>
        <span className="ck-budget-total"><b>{nf(withReserve)}</b> mAh avec réserve</span>
      </div>
      <div className="ck-budget-bar" role="img"
        aria-label={capacity ? `Prévu ${nf(usedPct!, 1)} %, réserve ${nf(reservePct!, 1)} %, libre ${nf(freePct!, 1)} % du pack` : 'Capacité du pack inconnue'}>
        {capacity ? (
          <>
            <i className="is-used" style={{ width: w(usedPct) }} />
            <i className="is-reserve" style={{ width: w(Math.min(reservePct ?? 0, 100 - (usedPct ?? 0))) }} />
            {realPct != null && <span className="ck-budget-real" style={{ left: w(realPct) }} title={`Réel ${nf(realPct, 1)} %`} />}
          </>
        ) : null}
      </div>
      <div className="ck-row3">
        <Readout label="Prévu" text={usedPct != null ? nf(usedPct, 1) : undefined} unit="%" size="sm"
          sub={realPct != null ? `réel ${nf(realPct, 1)} %` : `${nf(cruiseMah)} + ${nf(vtolMah)} VTOL`} />
        <Readout label={`Réserve ${Math.round(reserveFraction * 100)} %`} value={reserve} unit="mAh" size="sm" />
        <Readout label="Libre" text={freePct != null ? nf(freePct, 1) : undefined} unit="%" size="sm" level={level}
          sub={freePct == null ? 'pack inconnu' : freePct < 0 ? 'réserve entamée' : 'après réserve'} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Tape d'écart réel / estimé (−30 … +30 %), aiguille avec léger dépassement

export function DeviationTape({ pct, warn = 10, danger = 20 }: { pct: number | null; warn?: number; danger?: number }) {
  const W = 600, L = 30, R = 570, x = (v: number) => L + ((clamp(v, -30, 30) + 30) / 60) * (R - L);
  const ticks = [-30, -20, -10, 0, 10, 20, 30];
  return (
    <svg className="ck-dev" viewBox={`0 0 ${W} 74`} role="img" aria-label={`Écart ${pct != null ? Math.round(pct) : '—'} %`}>
      <rect x={x(-30)} y={18} width={x(warn) - x(-30)} height={16} rx={3} fill={CK.ok} opacity={0.16} />
      <rect x={x(warn)} y={18} width={x(danger) - x(warn)} height={16} fill={CK.warn} opacity={0.28} />
      <rect x={x(danger)} y={18} width={x(30) - x(danger)} height={16} rx={3} fill={CK.danger} opacity={0.32} />
      {Array.from({ length: 61 }, (_, i) => i - 30).filter((v) => v % 2 === 0).map((v) => (
        <line key={v} x1={x(v)} x2={x(v)} y1={v % 10 === 0 ? 12 : 36} y2={v % 10 === 0 ? 40 : 40} stroke={v === 0 ? CK.text : CK.dim} strokeWidth={v === 0 ? 2 : 1} />
      ))}
      {ticks.map((v) => <text key={v} x={x(v)} y={60} textAnchor="middle" className="ck-svg-tick">{v > 0 ? `+${v}` : v}</text>)}
      {pct != null && (
        <g className="ck-dev-needle" style={{ transform: `translateX(${x(pct)}px)` }}>
          <path d="M-9 0 L9 0 L0 13 Z" fill={CK.real} />
          <line x1={0} x2={0} y1={10} y2={44} stroke={CK.real} strokeWidth={3} strokeLinecap="round" />
        </g>
      )}
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------
// Échelle verticale de tension : actuelle, estimée, mini projetée à l'atterrissage, failsafe

export function VoltageTape({ now, est, landingMin, failsafe, lo = 37, hi = 51 }: { now: number | null; est: number | null; landingMin: number | null; failsafe: number; lo?: number; hi?: number }) {
  const [ref, { w, h }] = useSize<HTMLDivElement>();
  const T = 10, B = h - 10, X = 44;
  const y = (v: number) => B - ((clamp(v, lo, hi) - lo) / (hi - lo)) * (B - T);
  const labels = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  return (
    <div ref={ref} className="ck-vtape">
      <svg width={w} height={h} role="img" aria-label="Échelle de tension">
        <rect x={X - 9} y={T} width={18} height={B - T} rx={4} fill="rgba(255,255,255,0.04)" />
        <rect x={X - 9} y={y(failsafe)} width={18} height={B - y(failsafe)} fill={CK.danger} opacity={0.45} />
        <rect x={X - 9} y={y(failsafe + 0.5)} width={18} height={y(failsafe) - y(failsafe + 0.5)} fill={CK.warn} opacity={0.55} />
        {labels.map((v) => (
          <g key={v}>
            <line x1={X - 17} x2={X - 10} y1={y(v)} y2={y(v)} stroke={CK.dim} strokeWidth={v % 2 === 0 ? 1.5 : 1} />
            {v % 2 === 0 && <text x={X - 21} y={y(v) + 4} textAnchor="end" className="ck-svg-tick">{v}</text>}
          </g>
        ))}
        <line x1={X - 12} x2={X + 12} y1={y(failsafe)} y2={y(failsafe)} stroke={CK.danger} strokeWidth={2} />
        <text x={X + 16} y={y(failsafe) + 4} className="ck-svg-tick" fill={CK.danger}>failsafe</text>
        {est != null && (
          <g className="ck-vtape-mark" style={{ transform: `translateY(${y(est)}px)` }}>
            <line x1={X - 12} x2={X + 12} y1={0} y2={0} stroke={CK.est} strokeWidth={3} strokeDasharray="5 3" />
            <text x={X + 16} y={4} className="ck-svg-tick" fill={CK.est}>prévu</text>
          </g>
        )}
        {landingMin != null && (
          <g className="ck-vtape-mark" style={{ transform: `translateY(${y(landingMin)}px)` }}>
            <path d={`M${X + 10} 0 L${X + 22} -7 L${X + 22} 7 Z`} fill="none" stroke={CK.real} strokeWidth={2} strokeDasharray="2 2" />
            <text x={X + 26} y={4} className="ck-svg-tick">atterr.</text>
          </g>
        )}
        {now != null && (
          <g className="ck-vtape-mark" style={{ transform: `translateY(${y(now)}px)` }}>
            <path d={`M${X - 11} 0 L${X - 25} -9 L${X - 25} 9 Z`} fill={CK.real} />
            <rect x={X - 9} y={-2} width={18} height={4} fill={CK.real} />
          </g>
        )}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Échelle verticale de courant : batterie principale (plein) + moteurs VTOL (empilé, plus clair),
// courant prévu sur le tronçon en cours (tirets magenta), plage du stationnaire VTOL

export function CurrentTape({ main, vtol, est, hover = [90, 110], hi = 120 }: {
  main: number | null; vtol: number | null; est: number | null; hover?: [number, number]; hi?: number;
}) {
  const [ref, { w, h }] = useSize<HTMLDivElement>();
  const T = 10, B = h - 10, X = 44;
  const y = (v: number) => B - (clamp(v, 0, hi) / hi) * (B - T);
  const m = main ?? 0, v = vtol ?? 0;
  const ticks = Array.from({ length: hi / 10 + 1 }, (_, i) => i * 10);
  return (
    <div ref={ref} className="ck-vtape">
      <svg width={w} height={h} role="img" aria-label="Échelle de courant">
        <rect x={X - 9} y={T} width={18} height={B - T} rx={4} fill="rgba(255,255,255,0.04)" />
        <rect x={X - 9} y={y(hover[1])} width={18} height={y(hover[0]) - y(hover[1])} fill={CK.dim} opacity={0.35} />
        <text x={X + 16} y={(y(hover[0]) + y(hover[1])) / 2 + 4} className="ck-svg-tick">VTOL</text>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={X - 17} x2={X - 10} y1={y(t)} y2={y(t)} stroke={CK.dim} strokeWidth={t % 20 === 0 ? 1.5 : 1} />
            {t % 20 === 0 && <text x={X - 21} y={y(t) + 4} textAnchor="end" className="ck-svg-tick">{t}</text>}
          </g>
        ))}
        {main != null && <rect className="ck-ctape-bar" x={X - 9} y={y(m)} width={18} height={B - y(m)} fill={CK.real} opacity={0.85} />}
        {vtol != null && v > 0.5 && <rect className="ck-ctape-bar" x={X - 9} y={y(m + v)} width={18} height={y(m) - y(m + v)} fill={CK.real} opacity={0.4} />}
        {est != null && (
          <g className="ck-vtape-mark" style={{ transform: `translateY(${y(est)}px)` }}>
            <line x1={X - 12} x2={X + 12} y1={0} y2={0} stroke={CK.est} strokeWidth={3} strokeDasharray="5 3" />
            <text x={X + 16} y={4} className="ck-svg-tick" fill={CK.est}>prévu</text>
          </g>
        )}
        {main != null && (
          <g className="ck-vtape-mark" style={{ transform: `translateY(${y(m + v)}px)` }}>
            <path d={`M${X - 11} 0 L${X - 25} -9 L${X - 25} 9 Z`} fill={CK.real} />
          </g>
        )}
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Graphique le long de la mission (km) : estimation (tirets magenta), réel (cyan), projection

export interface CkSeries { key: string; label: string; color: string; dash?: 'dashed' | 'dotted'; points: { x: number; y: number }[]; /** aire dégradée sous la courbe */ area?: boolean }

function niceStep(span: number, n: number) {
  const raw = span / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw) ?? raw;
}

/** étiquette en pastille ; la largeur suit le texte mesuré (police du cockpit) */
function SvgPill({ x, y, label, text, fill, stroke, className }: { x: number; y: number; label: string; text: string; fill: string; stroke?: string; className?: string }) {
  const ref = useRef<SVGTextElement>(null);
  const [tw, setTw] = useState(label.length * 8);
  useLayoutEffect(() => {
    const n = ref.current?.getComputedTextLength();
    if (n && Math.abs(n - tw) > 0.5) setTw(n);
  }, [label, tw]);
  return (
    <g transform={`translate(${x},${y})`} className={className}>
      <rect x={0} y={-12} width={tw + 22} height={24} rx={12} fill={fill} stroke={stroke} strokeWidth={stroke ? 1.2 : 0} />
      <text ref={ref} x={11} y={4.5} className="ck-svg-badge" fill={text}>{label}</text>
    </g>
  );
}

export interface CkRefLine { y: number; label: string; color: string; badge?: boolean }
export interface CkBand { from: number; to: number; label: string; color: string }

export function CockpitChart({ series, xMax, now, markers = [], refLines = [], bands = [], yFormat, yMin }: {
  series: CkSeries[]; xMax: number; now: number | null; markers?: { x: number; label: string; color: string }[];
  /** lignes horizontales ; badge = étiquette en pastille bien visible (total prévu) */
  refLines?: CkRefLine[];
  /** bandes horizontales (réserve prévue) */
  bands?: CkBand[];
  yFormat: (v: number) => string; yMin?: number;
}) {
  const [ref, { w, h }] = useSize<HTMLDivElement>();
  const [hx, setHx] = useState<number | null>(null);
  const uid = useId().replace(/:/g, '');
  const all = series.flatMap((s) => s.points);
  const ys = all.map((p) => p.y).concat(refLines.map((r) => r.y), bands.flatMap((b) => [b.from, b.to]));
  let lo = ys.length ? Math.min(...ys) : 0, hi = ys.length ? Math.max(...ys) : 1;
  if (yMin != null) lo = Math.min(lo, yMin);
  if (hi - lo < 1e-6) hi = lo + 1;
  const step = niceStep(hi - lo, 4);
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const M = { l: 64, r: 16, t: 10, b: 22 };
  const iw = w - M.l - M.r, ih = h - M.t - M.b;
  const X = (v: number) => M.l + (xMax > 0 ? v / xMax : 0) * iw;
  const Y = (v: number) => M.t + ih - ((v - lo) / (hi - lo)) * ih;
  const path = (pts: { x: number; y: number }[]) => {
    const every = Math.max(1, Math.floor(pts.length / Math.max(60, iw)));
    return 'M' + pts.filter((_, i) => i % every === 0 || i === pts.length - 1).map((p) => `${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`).join('L');
  };
  const yTicks: number[] = [];
  for (let v = lo; v <= hi + step * 1e-3; v += step) yTicks.push(+v.toFixed(6));
  const xs = niceStep(xMax || 1, Math.max(2, Math.floor(iw / 120)));
  const xTicks: number[] = [];
  for (let v = 0; v <= xMax + 1e-6; v += xs) xTicks.push(v);
  const at = (pts: { x: number; y: number }[], xv: number) => {
    if (!pts.length || xv < pts[0].x || xv > pts[pts.length - 1].x) return null;
    let i = pts.findIndex((p) => p.x >= xv);
    if (i <= 0) return pts[0].y;
    const a = pts[i - 1], b = pts[i];
    return b.x === a.x ? b.y : a.y + ((b.y - a.y) * (xv - a.x)) / (b.x - a.x);
  };
  const tips = hx == null ? [] : series.map((s) => ({ s, v: at(s.points, hx) })).filter((t) => t.v != null);
  return (
    <div ref={ref} className="ck-chart" onPointerLeave={() => setHx(null)}>
      <svg width={w} height={h}>
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={M.l} x2={w - M.r} y1={Y(v)} y2={Y(v)} stroke={CK.line} />
            <text x={M.l - 8} y={Y(v) + 4} textAnchor="end" className="ck-svg-tick">{yFormat(v)}</text>
          </g>
        ))}
        {xTicks.map((v) => <text key={v} x={X(v)} y={h - 5} textAnchor="middle" className="ck-svg-tick">{nf(v, xs < 1 ? 1 : 0)} km</text>)}
        {markers.map((m) => (
          <g key={m.label}>
            <line x1={X(m.x)} x2={X(m.x)} y1={M.t} y2={M.t + ih} stroke={m.color} strokeOpacity={0.5} strokeDasharray="3 4" />
            <text x={X(m.x) + 5} y={M.t + 11} className="ck-svg-tick" fill={m.color}>{m.label}</text>
          </g>
        ))}
        {bands.map((b) => (
          <g key={b.label} className="ck-chart-band">
            <rect x={M.l} width={Math.max(0, iw)} y={Y(b.to)} height={Math.max(0, Y(b.from) - Y(b.to))} fill={b.color} opacity={0.13} />
            <line x1={M.l} x2={w - M.r} y1={Y(b.to)} y2={Y(b.to)} stroke={b.color} strokeOpacity={0.7} strokeDasharray="3 4" />
            <SvgPill x={M.l + 10} y={(Y(b.to) + Y(b.from)) / 2} label={b.label} text={b.color} fill="#121822" />
          </g>
        ))}
        {refLines.map((r) => (
          <g key={r.label}>
            <line x1={M.l} x2={w - M.r} y1={Y(r.y)} y2={Y(r.y)} stroke={r.color} strokeWidth={r.badge ? 2 : 1.5} strokeDasharray={r.badge ? undefined : '6 4'} strokeOpacity={r.badge ? 0.85 : 1} />
            {r.badge ? (
              // à gauche, sous la ligne : les courbes y sont encore basses (à droite elles rejoignent le total)
              <SvgPill x={M.l + 10} y={Y(r.y) + 17} label={r.label} text={r.color} fill="#121822" stroke={r.color} />
            ) : (
              <text x={w - M.r - 4} y={Y(r.y) - 6} textAnchor="end" className="ck-svg-tick" fill={r.color}>{r.label}</text>
            )}
          </g>
        ))}
        <defs>
          {series.filter((s) => s.area).map((s) => (
            <linearGradient key={s.key} id={`ck-area-${uid}-${s.key}`} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor={s.color} stopOpacity={0.28} />
              <stop offset="1" stopColor={s.color} stopOpacity={0} />
            </linearGradient>
          ))}
        </defs>
        {series.filter((s) => s.area && s.points.length > 1).map((s) => (
          <path key={`area-${s.key}`} d={`${path(s.points)}L${X(s.points[s.points.length - 1].x).toFixed(1)},${Y(lo).toFixed(1)}L${X(s.points[0].x).toFixed(1)},${Y(lo).toFixed(1)}Z`}
            fill={`url(#ck-area-${uid}-${s.key})`} stroke="none" />
        ))}
        {now != null && <line x1={X(now)} x2={X(now)} y1={M.t} y2={M.t + ih} stroke={CK.text} strokeOpacity={0.35} />}
        {series.filter((s) => s.points.length > 1).map((s) => (
          <path key={s.key} d={path(s.points)} fill="none" stroke={s.color} strokeWidth={s.dash ? 2 : 2.5}
            strokeDasharray={s.dash === 'dashed' ? '8 6' : s.dash === 'dotted' ? '1.5 6' : undefined} strokeLinecap="round" strokeLinejoin="round"
            />
        ))}
        {series.filter((s) => !s.dash && s.points.length).map((s) => {
          const p = s.points[s.points.length - 1];
          return <circle key={`dot-${s.key}`} cx={X(p.x)} cy={Y(p.y)} r={4.5} fill={s.color} stroke="#121822" strokeWidth={2} />;
        })}
        {hx != null && <>
          <line x1={X(hx)} x2={X(hx)} y1={M.t} y2={M.t + ih} stroke={CK.text} strokeOpacity={0.5} />
          {tips.map(({ s, v }) => <circle key={s.key} cx={X(hx)} cy={Y(v!)} r={4} fill={s.color} stroke="#121822" strokeWidth={2} />)}
        </>}
        <rect x={M.l} y={M.t} width={Math.max(0, iw)} height={Math.max(0, ih)} fill="transparent"
          onPointerMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHx(clamp(((e.clientX - r.left) / r.width) * xMax, 0, xMax)); }} />
      </svg>
      {hx != null && tips.length > 0 && (
        <div className="ck-tip" style={{ left: Math.min(X(hx) + 12, w - 190) }}>
          <b>{nf(hx, 1)} km</b>
          {tips.map(({ s, v }) => <span key={s.key}><i style={{ background: s.color }} />{s.label} <strong>{yFormat(v!)}</strong></span>)}
        </div>
      )}
    </div>
  );
}

/** Légende des courbes (forme du trait + couleur) */
export function ChartLegend({ items }: { items: { label: string; color: string; dash?: 'dashed' | 'dotted' }[] }) {
  return (
    <span className="ck-legend">
      {items.map((s) => (
        <span key={s.label}>
          <svg width="24" height="8" aria-hidden="true"><line x1="1" x2="23" y1="4" y2="4" stroke={s.color} strokeWidth={2.5} strokeLinecap="round" strokeDasharray={s.dash === 'dashed' ? '6 4' : s.dash === 'dotted' ? '1.5 4' : undefined} /></svg>
          {s.label}
        </span>
      ))}
    </span>
  );
}
