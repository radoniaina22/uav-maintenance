// Contrôle avant le décollage (carte « Préparation du vol ») : plan, drone, pack, tension au repos,
// vent prévu, énergie et tension d'atterrissage. Verdict vert / ambre / rouge, toujours avec un texte.
import type { Drone, PackStatusRow } from '../../lib/types';
import type { WindpathEstimate } from '../../lib/windpathEngine';
import { WEATHER_LIMITS } from '../../lib/dashboard';
import { THRESHOLDS } from '../../lib/format';
import { estimateMarginPct } from '../../lib/gcsFlights';
import type { CkLevel } from './instruments';
import { num } from './instruments';

/** Tension au repos d'un pack plein : 50,0 V au début des courbes WindPath (2 × 12S) ; en dessous, pack entamé */
export const FULL_PACK_WARN_V = 49.5;
export const FULL_PACK_DANGER_V = 48.5;
/** marge après réserve (%) : même seuil que l'alerte en vol (MARGIN_WARN_PCT) */
const MARGIN_WARN_PCT = 10;

export interface Check { id: string; label: string; level: CkLevel | null; text: string }

const worst = (ls: (CkLevel | null)[]): CkLevel | null =>
  ls.includes('danger') ? 'danger' : ls.includes('warn') ? 'warn' : ls.includes('ok') ? 'ok' : null;

export function preflightChecks(x: {
  missionPoints: number | null; missionStale: boolean;
  drone: Drone | null; boardKnown: boolean | null;
  pack: PackStatusRow | null; restingV: number | null; armed: boolean | null;
  est: WindpathEstimate | null; estimating: boolean; failsafeV: number; landingWarnMarginV: number;
}): Check[] {
  const out: Check[] = [];
  out.push(x.missionStale
    ? { id: 'plan', label: 'Plan', level: 'danger', text: 'nouveau plan non relu : « Read » dans Mission Planner' }
    : x.missionPoints ? { id: 'plan', label: 'Plan', level: 'ok', text: `${x.missionPoints} éléments lus dans le drone` }
      : { id: 'plan', label: 'Plan', level: 'warn', text: 'aucune mission lue' });

  out.push(!x.drone ? { id: 'drone', label: 'Drone', level: 'danger', text: 'à choisir en haut à gauche' }
    : { id: 'drone', label: 'Drone', level: x.boardKnown === false ? 'warn' : 'ok', text: `${x.drone.code}${x.boardKnown ? ' · carte de vol reconnue' : x.boardKnown === false ? ' · carte de vol différente de celle enregistrée' : ''}` });

  if (!x.pack) out.push({ id: 'pack', label: 'Pack', level: 'warn', text: 'pack à choisir' });
  else {
    const h = x.pack.min_health_pct, c = x.pack.max_cycle_pct;
    const hl: CkLevel | null = h == null ? null : h < THRESHOLDS.healthDangerPct ? 'danger' : h < THRESHOLDS.healthWarnPct ? 'warn' : 'ok';
    const cl: CkLevel | null = c == null ? null : c >= 100 ? 'danger' : c >= THRESHOLDS.batteryWarnPct ? 'warn' : 'ok';
    out.push({ id: 'pack', label: 'Pack', level: worst([hl, cl]) ?? 'ok',
      text: `pack ${x.pack.pack_number} · santé ${h != null ? `${num(h)} %` : 'non testée'} · cycles ${c != null ? `${num(c)} %` : '—'}` });
  }

  // tension au repos (moteurs arrêtés) : un pack entamé fausse l'estimation et réduit la marge
  if (x.restingV == null || x.armed) out.push({ id: 'tension', label: 'Tension', level: null, text: x.armed ? 'drone armé : contrôle au repos uniquement' : 'pas de mesure' });
  else out.push({ id: 'tension', label: 'Tension', level: x.restingV < FULL_PACK_DANGER_V ? 'danger' : x.restingV < FULL_PACK_WARN_V ? 'warn' : 'ok',
    text: `${num(x.restingV, 2)} V au repos${x.restingV < FULL_PACK_WARN_V ? ' : pack pas plein ?' : ''}` });

  if (!x.est) {
    out.push({ id: 'meteo', label: 'Vent', level: null, text: x.estimating ? 'calcul WindPath en cours…' : 'estimation WindPath indisponible' });
    return out;
  }
  const winds = x.est.points.map((p) => p.windMs).filter((w): w is number => w != null);
  const gusts = x.est.points.map((p) => p.gust).filter((w): w is number => w != null);
  const maxW = winds.length ? Math.max(...winds) : null, maxG = gusts.length ? Math.max(...gusts) : null;
  const wl: CkLevel = (maxW != null && maxW > WEATHER_LIMITS.windMax) || (maxG != null && maxG > WEATHER_LIMITS.gustMax) ? 'danger'
    : maxW != null && maxW > WEATHER_LIMITS.windOk ? 'warn' : 'ok';
  out.push({ id: 'meteo', label: 'Vent', level: maxW == null ? null : wl,
    text: maxW == null ? 'prévision indisponible' : `max ${num(maxW, 1)} m/s${maxG != null ? ` · rafales ${num(maxG, 1)} m/s` : ''} sur la route` });

  const m = estimateMarginPct(x.est);
  out.push({ id: 'energie', label: 'Énergie', level: m == null ? null : m < 0 ? 'danger' : m < MARGIN_WARN_PCT ? 'warn' : 'ok',
    text: m == null ? 'capacité du pack inconnue' : m < 0 ? `réserve de ${Math.round(x.est.reserveFraction * 100)} % entamée (${num(m, 1)} %)` : `${num(m, 1)} % libres après réserve` });

  const lv = x.est.landingMinV;
  out.push({ id: 'atterrissage', label: 'Atterrissage', level: lv == null ? null : lv < x.failsafeV ? 'danger' : lv < x.failsafeV + x.landingWarnMarginV ? 'warn' : 'ok',
    text: lv == null ? 'tension mini inconnue' : `${num(lv, 1)} V mini prévus (seuil ${x.failsafeV} V)` });
  return out;
}

export const checksLevel = (cs: Check[]) => worst(cs.map((c) => c.level));

export function PreflightList({ checks }: { checks: Check[] }) {
  const lvl = checksLevel(checks);
  return (
    <div className={`ck-preflight is-${lvl ?? 'off'}`}>
      <div className="ck-preflight-head">
        <span>Contrôle avant vol</span>
        <b>{lvl === 'danger' ? 'NE PAS DÉCOLLER EN L\'ÉTAT' : lvl === 'warn' ? 'À VÉRIFIER' : lvl === 'ok' ? 'PRÊT' : '—'}</b>
      </div>
      <ul>
        {checks.map((c) => (
          <li key={c.id} className={c.level ? `is-${c.level}` : 'is-off'}>
            <i aria-hidden="true" />
            <span className="ck-preflight-label">{c.label}</span>
            <span className="ck-preflight-text">{c.level === 'danger' ? '■ ' : c.level === 'warn' ? '▲ ' : ''}{c.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
