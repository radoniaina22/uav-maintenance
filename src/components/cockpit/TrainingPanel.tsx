// Mode entraînement (rejeu seulement) : déclenchement des pannes simulées pendant le rejeu d'un vol réel.
import { FAULT_LABELS } from '../../lib/tlog/training';
import type { FaultId, FaultInjector } from '../../lib/tlog/training';

const ORDER: FaultId[] = ['tension', 'conso', 'vent', 'liaison'];

const HELP: Record<FaultId, string> = {
  tension: 'Tension de la batterie principale abaissée progressivement (cellule faible, mauvaise connexion) : tension mini d\'atterrissage projetée, seuil de 38 V.',
  conso: 'Courant et compteur mAh augmentés (hélice abîmée, colis qui traîne) : écart à l\'estimation, marge, point de non-retour.',
  vent: 'Vent mesuré remplacé, vitesse sol réduite et consommation au km augmentée. La position reste celle du vol enregistré.',
  liaison: 'Plus aucun paquet reçu : chiffres figés, dernière position connue, estimation d\'après le plan.',
};

const mmss = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function TrainingPanel({ injector, now, time, onChange, onClose }: {
  injector: FaultInjector;
  /** heure simulée du rejeu (horloge du tlog) */
  now: number | null;
  /** formatage d'une heure du tlog */
  time: (t: number) => string;
  onChange: (event: { t: number; text: string } | null) => void;
  onClose: () => void;
}) {
  const s = injector.settings;
  const t = now ?? injector.now;
  const set = (fn: () => void) => { fn(); onChange(null); };
  const toggle = (id: FaultId) => {
    if (injector.active[id]) injector.stop(id, t); else injector.start(id, t);
    onChange(injector.events[injector.events.length - 1] ?? null);
  };

  const params = (id: FaultId, disabled: boolean) => {
    switch (id) {
      case 'tension':
        return (
          <>
            <select className="ck-select" disabled={disabled} value={s.tension.dropV} aria-label="Chute de tension"
              onChange={(e) => set(() => { s.tension.dropV = Number(e.target.value); })}>
              {[1, 2, 3, 4, 6].map((v) => <option key={v} value={v}>− {v} V</option>)}
            </select>
            <select className="ck-select" disabled={disabled} value={s.tension.rampS} aria-label="Durée de la chute"
              onChange={(e) => set(() => { s.tension.rampS = Number(e.target.value); })}>
              {[[10, 'brutale'], [120, 'en 2 min'], [300, 'en 5 min']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </>
        );
      case 'conso':
        return (
          <select className="ck-select" disabled={disabled} value={s.conso.factor} aria-label="Facteur de consommation"
            onChange={(e) => set(() => { s.conso.factor = Number(e.target.value); })}>
            {[1.15, 1.3, 1.5, 2].map((v) => <option key={v} value={v}>courant × {v.toLocaleString('fr-FR')}</option>)}
          </select>
        );
      case 'vent':
        return (
          <>
            <select className="ck-select" disabled={disabled} value={s.vent.speedMs} aria-label="Vitesse du vent"
              onChange={(e) => set(() => { s.vent.speedMs = Number(e.target.value); })}>
              {[8, 10, 12, 14, 16, 18].map((v) => <option key={v} value={v}>{v} m/s</option>)}
            </select>
            <select className="ck-select" disabled={disabled} value={s.vent.from} aria-label="Direction du vent"
              onChange={(e) => set(() => { s.vent.from = e.target.value as typeof s.vent.from; })}>
              <option value="face">de face</option>
              <option value="travers">de travers</option>
              <option value="arriere">arrière</option>
            </select>
          </>
        );
      case 'liaison':
        return (
          <select className="ck-select" disabled={disabled} value={s.liaison.durationS} aria-label="Durée de la coupure"
            onChange={(e) => set(() => { s.liaison.durationS = Number(e.target.value); })}>
            {[[30, '30 s'], [120, '2 min'], [300, '5 min'], [0, "jusqu'à l'arrêt"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        );
    }
  };

  return (
    <section className="ck-training" aria-label="Entraînement : pannes simulées">
      <header>
        <b>Entraînement · pannes simulées</b>
        <button type="button" className="ck-btn" onClick={onClose} aria-label="Fermer le panneau d'entraînement">✕</button>
      </header>
      <p className="ck-dim">Rejeu d'un vol réel : le cockpit réagit comme en vol (écarts, alertes vocales, point de non-retour). Rien n'est enregistré ni partagé.</p>
      <ul>
        {ORDER.map((id) => {
          const a = injector.active[id];
          return (
            <li key={id} className={a ? 'is-active' : ''}>
              <span className="ck-training-name" title={HELP[id]}>{FAULT_LABELS[id]}</span>
              <span className="ck-training-params">{params(id, !!a)}</span>
              <span className="ck-training-state">{a ? `active ${mmss(t - a.since)}${a.until != null ? ` / ${mmss(a.until - a.since)}` : ''}` : ''}</span>
              <button type="button" className={`ck-btn${a ? ' is-danger' : ' is-accent'}`} onClick={() => toggle(id)}>{a ? 'Arrêter' : 'Déclencher'}</button>
            </li>
          );
        })}
      </ul>
      {injector.events.length > 0 && (
        <ol className="ck-training-log">
          {injector.events.slice(-3).reverse().map((e, i) => <li key={`${e.t}-${i}`}><span>{time(e.t)}</span>{e.text}</li>)}
        </ol>
      )}
    </section>
  );
}
