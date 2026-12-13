// Point de non-retour (colonne Arrivée, croisière aller) : jusqu'où un demi-tour direct vers le home garde la réserve.
import { num } from './instruments';
import type { NoReturn } from '../../lib/tlog/noReturn';

/** durée lisible (pas au format mm:ss, qui se confond avec une heure à côté de l'heure d'arrivée) */
const dur = (s: number) => {
  const r = Math.max(0, Math.round(s));
  return r < 120 ? `${r} s` : `${Math.round(r / 60)} min`;
};

export function NoReturnBlock({ pnr }: { pnr: NoReturn }) {
  const lvl = pnr.level !== 'ok' ? pnr.level : pnr.passed ? 'warn' : 'ok';
  const b = pnr.basis;
  const why = `Demi-tour direct vers le home : ${num(b.airspeedMs, 1)} m/s air, vent ${b.windMeasured ? 'mesuré' : 'prévu'} ${num(b.windMs, 1)} m/s`
    + `${b.windDir != null ? ` du ${Math.round(b.windDir)}°` : ''}, consommation de croisière mesurée ${num(b.currentA)} A (5 dernières minutes), atterrissage VTOL calibré.`
    + ' Point de non-retour : au-delà, un demi-tour entamerait la réserve.';
  const main = pnr.passed ? 'dépassé'
    : pnr.beyondTurn ? 'au-delà du largage'
    : `dans ${dur(pnr.pnrInS ?? 0)} · ${num(pnr.pnrDistKm ?? 0, 1)} km`;
  return (
    <div className={`ck-pnr is-${lvl}`} title={why} role={pnr.level !== 'ok' ? 'alert' : undefined}>
      <span className="ck-pnr-label">Non-retour</span>
      <span className="ck-pnr-main">{main}</span>
      <span className="ck-pnr-sub">
        Demi-tour : {num(pnr.now.km, 1)} km · {Number.isFinite(pnr.now.seconds) ? dur(pnr.now.seconds) : '—'} · marge{' '}
        <b>{Number.isFinite(pnr.now.marginPct) ? `${Math.round(pnr.now.marginPct)} %` : '—'}</b>
      </span>
    </div>
  );
}
