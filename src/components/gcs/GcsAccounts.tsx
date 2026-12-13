// Écrans de compte de l'application GCS : choix du pilote (code PIN), connexion par mot de passe,
// création du code, menu du compte dans le pied du cockpit.
import { FormEvent, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { initials, passwordSignIn, switchAccount } from '../../lib/gcs';
import type { GcsAccount } from '../../lib/gcs';
import './gcs.css';

const PIN_MIN = 4;
const PIN_MAX = 6;

/** Cadre commun : plein écran (aucune session) ou fenêtre par-dessus le cockpit */
export function GcsFrame({ modal, title, sub, onClose, children }: {
  modal?: boolean; title: string; sub?: ReactNode; onClose?: () => void; children: ReactNode;
}) {
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className={`gx-screen${modal ? ' is-modal' : ''}`} role={modal ? 'dialog' : undefined} aria-modal={modal || undefined} aria-label={title}>
      <div className="gx-card">
        <header className="gx-head">
          <img src="./gcs-icon.svg" alt="" width={40} height={40} />
          <div>
            <div className="gx-title">{title}</div>
            {sub && <div className="gx-sub">{sub}</div>}
          </div>
          {onClose && <button type="button" className="gx-btn is-ghost gx-close" onClick={onClose} aria-label="Fermer">✕</button>}
        </header>
        {children}
      </div>
    </div>
  );
}

/** Clavier PIN : chiffres au clavier ou à la souris ; validé tout seul à la longueur connue du code */
export function PinPad({ length, busy, error, onSubmit, label }: {
  length: number | null; busy?: boolean; error?: string | null; onSubmit: (pin: string) => void; label: string;
}) {
  const [pin, setPin] = useState('');
  const submit = useRef(onSubmit);
  submit.current = onSubmit;
  const push = useCallback((d: string) => setPin((p) => (p.length >= PIN_MAX ? p : p + d)), []);
  const back = useCallback(() => setPin((p) => p.slice(0, -1)), []);
  // la saisie est vidée à l'envoi : un même code ne peut pas partir deux fois (chaque code faux compte une seule fois)
  const send = useCallback((p: string) => {
    if (p.length < PIN_MIN) return;
    setPin('');
    submit.current(p);
  }, []);
  useEffect(() => { if (length && pin.length === length) send(pin); }, [pin, length, send]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (busy) return;
      if (/^\d$/.test(e.key)) push(e.key);
      else if (e.key === 'Backspace') back();
      else if (e.key === 'Enter') send(pin);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, pin, push, back, send]);
  const dots = length ?? Math.max(PIN_MIN, pin.length);
  return (
    <div className="gx-pin">
      <div className="gx-pin-label">{label}</div>
      <div className={`gx-dots${error ? ' is-error' : ''}`} aria-label={`${pin.length} chiffre${pin.length > 1 ? 's' : ''} saisi${pin.length > 1 ? 's' : ''}`}>
        {Array.from({ length: dots }, (_, i) => <i key={i} className={i < pin.length ? 'is-on' : ''} />)}
      </div>
      <div className="gx-keys">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <button key={d} type="button" className="gx-key" disabled={busy} onClick={() => push(d)}>{d}</button>
        ))}
        <button type="button" className="gx-key is-soft" disabled={busy || !pin} onClick={back} aria-label="Effacer le dernier chiffre">⌫</button>
        <button type="button" className="gx-key" disabled={busy} onClick={() => push('0')}>0</button>
        <button type="button" className="gx-key is-ok" disabled={busy || pin.length < PIN_MIN} onClick={() => send(pin)} aria-label="Valider">✓</button>
      </div>
      <div className="gx-msg" role="alert">{busy ? 'Vérification…' : error ?? ''}</div>
    </div>
  );
}

/** Connexion e-mail + mot de passe (compact, pour la fenêtre de changement de pilote) */
export function PasswordForm({ email: initial, onBack }: { email?: string; onBack?: () => void }) {
  const [email, setEmail] = useState(initial ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const err = await passwordSignIn(email.trim(), password);
    setBusy(false);
    if (err) setError(err);
  };
  return (
    <form className="gx-form" onSubmit={submit}>
      <label className="gx-field">
        <span>Email</span>
        <input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus={!initial} />
      </label>
      <label className="gx-field">
        <span>Mot de passe</span>
        <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} autoFocus={!!initial} />
      </label>
      {error && <div className="gx-msg is-error" role="alert">{error}</div>}
      <div className="gx-actions">
        {onBack && <button type="button" className="gx-btn is-ghost" onClick={onBack}>Retour</button>}
        <button className="gx-btn is-primary" disabled={busy}>{busy ? 'Connexion…' : 'Se connecter'}</button>
      </div>
    </form>
  );
}

/**
 * Choix du pilote : liste des comptes mémorisés sur ce poste, puis code PIN.
 * Sans session (démarrage) en plein écran, sinon dans une fenêtre au-dessus du cockpit.
 */
export function AccountPicker({ accounts, currentUserId, target, warn, modal, onCancel, onOtherAccount, onDone }: {
  accounts: GcsAccount[];
  currentUserId?: string | null;
  /** commandant à présélectionner (signature du CRM) */
  target?: { pilotId: string; name: string } | null;
  /** avertissement à confirmer avant de changer (vol posé non enregistré) */
  warn?: string | null;
  modal?: boolean;
  onCancel?: () => void;
  /** connexion par mot de passe en plein écran (page de connexion complète) ; sinon formulaire compact */
  onOtherAccount?: () => void;
  onDone?: () => void;
}) {
  const others = accounts.filter((a) => a.userId !== currentUserId);
  const targetAccount = target ? others.find((a) => a.pilotId === target.pilotId) ?? null : null;
  const [warnOk, setWarnOk] = useState(!warn);
  const [chosen, setChosen] = useState<GcsAccount | null>(targetAccount);
  const [password, setPassword] = useState<{ email?: string; reason?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choose = (a: GcsAccount) => {
    setError(null);
    if (!a.hasToken) setPassword({ email: a.email, reason: 'Code PIN désactivé pour ce compte : saisissez le mot de passe.' });
    else setChosen(a);
  };
  const submitPin = async (pin: string) => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    const r = await switchAccount(chosen.userId, pin);
    setBusy(false);
    if (r.ok) { onDone?.(); return; }
    if (r.needPassword) setPassword({ email: chosen.email, reason: r.message });
    else setError(r.message);
  };
  const other = () => (onOtherAccount ? onOtherAccount() : setPassword({}));

  const sub = target
    ? <>Visa pilote du CRM : à signer avec le compte de <b>{target.name}</b></>
    : 'Changement de pilote après l\'atterrissage';
  let body: ReactNode;
  if (!warnOk && warn) {
    body = (
      <div className="gx-warn">
        <p>▲ {warn}</p>
        <div className="gx-actions">
          <button type="button" className="gx-btn is-ghost" onClick={onCancel}>Annuler</button>
          <button type="button" className="gx-btn is-warn" onClick={() => setWarnOk(true)}>Changer quand même</button>
        </div>
      </div>
    );
  } else if (password) {
    body = (
      <>
        {password.reason && <div className="gx-msg is-error">{password.reason}</div>}
        <PasswordForm email={password.email} onBack={() => { setPassword(null); setChosen(null); }} />
      </>
    );
  } else if (chosen) {
    body = (
      <div className="gx-unlock">
        <div className="gx-who">
          <span className="gx-avatar is-lg">{initials(chosen.name)}</span>
          <div><b>{chosen.name}</b><small>{chosen.portName ?? chosen.email}</small></div>
        </div>
        <PinPad key={chosen.userId} length={chosen.pinLength} busy={busy} error={error} onSubmit={submitPin} label="Code PIN" />
        <div className="gx-actions is-split">
          <button type="button" className="gx-btn is-ghost" onClick={() => { setChosen(null); setError(null); }}>← Autre pilote</button>
          <button type="button" className="gx-link" onClick={() => setPassword({ email: chosen.email })}>Code oublié : mot de passe</button>
        </div>
      </div>
    );
  } else {
    body = (
      <>
        {target && !targetAccount && (
          <div className="gx-msg">{target.name} n'est pas encore mémorisé sur ce poste : « Autre compte » pour se connecter avec son mot de passe.</div>
        )}
        <ul className="gx-list">
          {others.map((a) => (
            <li key={a.userId}>
              <button type="button" className="gx-account" onClick={() => choose(a)}>
                <span className="gx-avatar">{initials(a.name)}</span>
                <span className="gx-account-text"><b>{a.name}</b><small>{a.portName ?? a.email}</small></span>
                <span className="gx-account-go">{a.hasToken ? 'Code PIN ›' : 'Mot de passe ›'}</span>
              </button>
            </li>
          ))}
          <li>
            <button type="button" className="gx-account is-other" onClick={other}>
              <span className="gx-avatar is-plus">+</span>
              <span className="gx-account-text"><b>Autre compte</b><small>e-mail et mot de passe</small></span>
            </button>
          </li>
        </ul>
        {onCancel && (
          <div className="gx-actions">
            <button type="button" className="gx-btn is-ghost" onClick={onCancel}>Annuler</button>
          </div>
        )}
      </>
    );
  }
  return (
    <GcsFrame modal={modal} title="Qui pilote ?" sub={sub} onClose={busy ? undefined : onCancel}>
      {body}
    </GcsFrame>
  );
}

/** Création (ou changement) du code PIN du compte connecté : saisie puis confirmation */
export function PinSetup({ name, change, onSave, onSkip }: {
  name: string; change?: boolean; onSave: (pin: string) => Promise<void>; onSkip: () => void;
}) {
  const [first, setFirst] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (pin: string) => {
    if (first === null) { setFirst(pin); setError(null); return; }
    if (pin !== first) { setFirst(null); setError('Les deux codes sont différents : recommencez.'); return; }
    setBusy(true);
    try { await onSave(pin); } catch (e) { setError((e as Error).message); setFirst(null); setBusy(false); }
  };
  return (
    <GcsFrame modal title={change ? 'Changer mon code PIN' : 'Mémoriser ce compte sur ce poste'} sub={name} onClose={onSkip}>
      {!change && (
        <p className="gx-text">
          Après l'atterrissage, le pilote suivant choisit son nom et tape son code : plus besoin de retaper e-mail et mot de passe.
          Le code (4 à 6 chiffres) ne sert que sur ce portable. Votre session y est gardée chiffrée par Windows.
        </p>
      )}
      <PinPad key={first === null ? 'a' : 'b'} length={first?.length ?? null} busy={busy} error={error} onSubmit={submit}
        label={first === null ? 'Choisissez un code' : 'Confirmez le code'} />
      <div className="gx-actions">
        <button type="button" className="gx-btn is-ghost" onClick={onSkip}>{change ? 'Annuler' : 'Ne pas mémoriser'}</button>
      </div>
    </GcsFrame>
  );
}

/** Bouton du compte dans le pied du cockpit, avec son menu */
export function AccountMenu({ name, email, portName, remembered, blocked, onSwitch, onPin, onSite, onLogout, onLogs, onCheck }: {
  name: string; email: string; portName: string | null; remembered: boolean;
  /** raison pour laquelle on ne peut pas changer de pilote maintenant (drone armé) */
  blocked: string | null;
  onSwitch: () => void; onPin: () => void; onSite: () => void; onLogout: () => void;
  /** ouvre le dossier des journaux du poste (application 0.6.3+) */
  onLogs?: () => void;
  /** ouvre la fenêtre de vérification des vols du poste (application 0.6.6+) */
  onCheck?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) { setConfirm(false); return; }
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey); };
  }, [open]);
  const run = (f: () => void) => () => { setOpen(false); f(); };
  return (
    <div className="gx-menu-wrap" ref={box}>
      <button type="button" className="ck-btn gx-me" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} title={`Connecté : ${name} (${email})`}>
        <span className="gx-avatar is-sm">{initials(name)}</span>{name}
      </button>
      {open && (
        <div className="gx-menu" role="menu">
          <div className="gx-menu-head">
            <b>{name}</b>
            <small>{email}{portName ? ` · ${portName}` : ''}</small>
          </div>
          <button type="button" role="menuitem" disabled={!!blocked} onClick={run(onSwitch)} title={blocked ?? undefined}>
            Changer de pilote{blocked && <small>{blocked}</small>}
          </button>
          <button type="button" role="menuitem" onClick={run(onPin)}>{remembered ? 'Changer mon code PIN' : 'Mémoriser ce compte (code PIN)'}</button>
          <button type="button" role="menuitem" onClick={run(onSite)}>Ouvrir UAV Maintenance dans le navigateur</button>
          {onCheck && <button type="button" role="menuitem" onClick={run(onCheck)}>Vérifier les vols de ce poste</button>}
          {onLogs && <button type="button" role="menuitem" onClick={run(onLogs)}>Ouvrir les journaux de ce poste</button>}
          {confirm ? (
            <div className="gx-menu-confirm">
              <span>Se déconnecter et retirer ce compte du poste ?</span>
              <div>
                <button type="button" className="gx-btn is-ghost" onClick={() => setConfirm(false)}>Annuler</button>
                <button type="button" className="gx-btn is-danger" onClick={run(onLogout)}>Se déconnecter</button>
              </div>
            </div>
          ) : (
            <button type="button" role="menuitem" className="is-danger" disabled={!!blocked} onClick={() => setConfirm(true)} title={blocked ?? undefined}>
              Se déconnecter…
            </button>
          )}
        </div>
      )}
    </div>
  );
}
