// Application Windows GCS : uniquement le cockpit (Pilotage) et les pages utiles juste après un vol
// (fiche du vol, CRM à signer, OT créé depuis un constat) et la vérification des vols du poste, ouverts dans des
// fenêtres secondaires.
// Le reste du site s'ouvre dans le navigateur. Les pilotes se succèdent au sol avec un code PIN (lib/gcs.ts).
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { Session } from '@supabase/supabase-js';
import { isConfigured, supabase } from './lib/supabase';
import { AppProvider, useApp } from './lib/app';
import { GcsUiContext, initials, isGcsChild, isLoggingOut, isNetworkAuthError, isSessionRejected, storedSession, logoutAndForget, rememberAccount, syncTokens, useGcsAccounts } from './lib/gcs';
import type { GcsUi } from './lib/gcs';
import { gcsBridge } from './lib/tlog/source';
import { gcsLog, logPageErrors } from './lib/gcsLog';
import { pageTitle } from './lib/nav';
import { lazyPage, PageLoading } from './lib/lazyPage';
import ErrorBoundary from './components/ErrorBoundary';
import { AccountPicker, PinSetup } from './components/gcs/GcsAccounts';
import Login from './pages/Login';
import './components/gcs/gcs.css';

const Pilotage = lazyPage(() => import('./pages/Pilotage'));
const FlightDetail = lazyPage(() => import('./pages/FlightDetail'));
const FlightForm = lazyPage(() => import('./pages/FlightForm'));
const FlightCrm = lazyPage(() => import('./pages/FlightCrm'));
const WorkOrderDetail = lazyPage(() => import('./pages/WorkOrderDetail'));
const FlightCheck = lazyPage(() => import('./pages/FlightCheck'));

/** « ne pas mémoriser » choisi pour ce compte : on ne redemande pas jusqu'à la fermeture de l'application */
const SKIP_KEY = 'uav.gcs.noRemember';
const skipped = (id: string) => { try { return (sessionStorage.getItem(SKIP_KEY) ?? '').split(',').includes(id); } catch { return false; } };
const skip = (id: string) => { try { sessionStorage.setItem(SKIP_KEY, `${sessionStorage.getItem(SKIP_KEY) ?? ''},${id}`); } catch { /* stockage indisponible */ } };

/** session perdue sans déconnexion demandée : reconnexion automatique avec les derniers jetons */
export interface LostSession {
  session: Session;
  /** le serveur a refusé ces jetons : seule une reconnexion (code PIN ou mot de passe) peut la rétablir */
  rejected: boolean;
}
const RETRY_MS = 20_000;
/** nom du compte pour le journal (jamais l'e-mail ni un jeton) */
const who = (s: Session | null | undefined) =>
  !s ? 'aucun compte' : ((s.user.user_metadata as { full_name?: string } | null)?.full_name?.trim() || `compte ${s.user.id.slice(0, 8)}`);

export default function GcsApp() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [passwordLogin, setPasswordLogin] = useState(false);
  const [lost, setLost] = useState<LostSession | null>(null);
  const lastSession = useRef<Session | null>(null);
  const lostRef = useRef(false);
  lostRef.current = !!lost;
  const accounts = useGcsAccounts();

  useEffect(() => {
    logPageErrors();
    supabase.auth.getSession().then(({ data, error }) => {
      // démarrage sans internet, jeton expiré : la session existe encore sur le poste mais n'a pas pu être renouvelée.
      // Le cockpit démarre avec elle (données hors ligne) et la reconnexion se fait au retour du réseau.
      const kept = !data.session && isNetworkAuthError(error) ? storedSession() : null;
      if (kept) {
        lastSession.current = kept;
        setLost({ session: kept, rejected: false });
        gcsLog('warn', `Démarrage sans connexion au serveur : session de ${who(kept)} reprise du poste, reconnexion au retour du réseau`);
      } else lastSession.current = data.session;
      setSession(data.session);
      gcsLog('info', `${isGcsChild() ? 'Fenêtre secondaire' : 'Cockpit'} chargé · ${data.session ? `session de ${who(data.session)}` : kept ? 'session hors ligne' : 'aucune session'}`);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      if (event === 'SIGNED_IN' && s?.user.id !== lastSession.current?.user.id) gcsLog('info', `Connecté : ${who(s)}`);
      else if (event === 'TOKEN_REFRESHED') gcsLog('info', `Session renouvelée (${who(s)})`);
      else if (event === 'SIGNED_OUT') gcsLog(isLoggingOut() ? 'info' : 'warn', isLoggingOut() ? 'Déconnexion demandée par le pilote' : `Session perdue sans déconnexion demandée (${who(lastSession.current)}) : cockpit conservé, reconnexion automatique`);
      if (s) {
        if (lostRef.current) gcsLog('info', `Session rétablie (${who(s)})`);
        lastSession.current = s;
        setLost(null);
      } else if (event === 'SIGNED_OUT' && lastSession.current && !isLoggingOut()) {
        // fin de session non demandée (renouvellement refusé, réseau, autre fenêtre) : le cockpit reste affiché,
        // le suivi du vol continue et la session est rétablie dès que possible
        const prev = lastSession.current;
        setLost((l) => l ?? { session: prev, rejected: false });
      } else {
        lastSession.current = null;
        setLost(null);
        setPasswordLogin(false);
      }
      // rotation des jetons : le poste garde le dernier, sinon le prochain retour à ce compte échouerait
      if (s && (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN')) void syncTokens(s);
      void accounts.reload();
    });
    return () => sub.subscription.unsubscribe();
  }, [accounts.reload]);

  // reconnexion automatique : derniers jetons connus, toutes les 20 s et au retour du réseau
  useEffect(() => {
    if (!lost || lost.rejected) return;
    const { access_token, refresh_token } = lost.session;
    let busy = false, alive = true;
    const attempt = async () => {
      if (busy || !alive) return;
      busy = true;
      try {
        const { error } = await supabase.auth.setSession({ access_token, refresh_token });
        if (error) gcsLog(isSessionRejected(error) ? 'error' : 'warn', `Reconnexion automatique : ${error.message}${isSessionRejected(error) ? ' (refusée : code PIN ou mot de passe nécessaire)' : ''}`);
        if (error && alive && isSessionRejected(error)) setLost((l) => (l ? { ...l, rejected: true } : l));
      } catch { /* réseau : nouvel essai plus tard */ } finally {
        busy = false;
      }
    };
    void attempt();
    const t = window.setInterval(() => void attempt(), RETRY_MS);
    window.addEventListener('online', attempt);
    return () => { alive = false; window.clearInterval(t); window.removeEventListener('online', attempt); };
  }, [lost?.session, lost?.rejected]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!isConfigured) return <div className="center-screen"><div className="card narrow"><h1>Configuration manquante</h1></div></div>;
  if (session === undefined || accounts.list === null) return <div className="gx-screen">Chargement…</div>;
  // session perdue en cours d'utilisation : on garde le cockpit (vol en cours, bilan non enregistré)
  const shown = session ?? lost?.session ?? null;
  if (!shown) {
    // démarrage sans session : les pilotes mémorisés sur ce poste, sinon la connexion habituelle
    if (accounts.list.length && !passwordLogin) {
      return <AccountPicker accounts={accounts.list} onOtherAccount={() => setPasswordLogin(true)} />;
    }
    return (
      <>
        <Login />
        {accounts.list.length > 0 && (
          <button type="button" className="gx-btn gcs-back-to-pilots" onClick={() => setPasswordLogin(false)}>← Pilotes de ce poste</button>
        )}
      </>
    );
  }

  return (
    <AppProvider session={shown}>
      <GcsShell accounts={accounts.list} reloadAccounts={accounts.reload} lost={session ? null : lost} />
    </AppProvider>
  );
}

function GcsShell({ accounts, reloadAccounts, lost }: {
  accounts: GcsUi['accounts']; reloadAccounts: () => Promise<void>; lost: LostSession | null;
}) {
  const { session, pilot, myPort } = useApp();
  const userId = session.user.id;
  const name = pilot?.full_name?.trim() || (session.user.user_metadata as { full_name?: string } | null)?.full_name || session.user.email || 'Pilote';
  const current = accounts.find((a) => a.userId === userId) ?? null;
  const child = isGcsChild();
  const [picker, setPicker] = useState<{ target?: { pilotId: string; name: string } | null; warn?: string | null } | null>(null);
  const [pin, setPin] = useState<'offer' | 'change' | null>(null);

  // nom, fiche pilote et drone port à jour sur le poste
  useEffect(() => {
    if (current && !lost) void syncTokens(session, { name, pilotId: pilot?.id ?? null, portName: myPort?.name ?? null }).then(reloadAccounts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, current?.userId, name, pilot?.id, myPort?.name, !lost]);

  // compte changé (code PIN ou mot de passe) : la fenêtre de choix du pilote a fait son travail
  useEffect(() => { setPicker(null); }, [userId]);

  // première connexion de ce compte sur le poste : proposer de le mémoriser avec un code PIN
  useEffect(() => {
    if (child || current || lost || skipped(userId) || !gcsBridge()?.accountSave) return;
    setPin('offer');
  }, [child, current, userId, !!lost]); // eslint-disable-line react-hooks/exhaustive-deps

  const ui = useMemo<GcsUi>(() => ({
    accounts,
    current,
    openSwitch: (opts) => setPicker(opts ?? {}),
    openPin: () => setPin(current ? 'change' : 'offer'),
    logout: () => { void logoutAndForget(); },
  }), [accounts, current]);

  const savePin = async (code: string) => {
    await rememberAccount({ name, pilotId: pilot?.id ?? null, portName: myPort?.name ?? null }, code);
    await reloadAccounts();
    setPin(null);
  };

  return (
    <GcsUiContext.Provider value={ui}>
      <ErrorBoundary>
        <Suspense fallback={<PageLoading />}>
          <Routes>
            <Route path="pilotage" element={<Pilotage />} />
            {/* fenêtre à part (vérification des vols du poste), jamais dans le cockpit */}
            <Route path="verification" element={<FlightCheck />} />
            <Route element={<DocLayout name={name} />}>
              <Route path="vols/:id" element={<FlightDetail />} />
              <Route path="vols/:id/modifier" element={<FlightForm />} />
              <Route path="vols/:id/crm" element={<FlightCrm />} />
              <Route path="ordres-travail/:id" element={<WorkOrderDetail />} />
              <Route path="*" element={child ? <NotInGcs /> : <Navigate to="/pilotage" replace />} />
            </Route>
          </Routes>
        </Suspense>
      </ErrorBoundary>
      {lost && <LostBanner lost={lost} name={name} onReconnect={() => setPicker({})} />}
      {picker && (
        <AccountPicker modal accounts={accounts} currentUserId={lost ? null : userId} target={picker.target} warn={picker.warn}
          onCancel={() => setPicker(null)} onDone={() => setPicker(null)} />
      )}
      {pin && (
        <PinSetup name={name} change={pin === 'change'} onSave={savePin}
          onSkip={() => { if (pin === 'offer') skip(userId); setPin(null); }} />
      )}
    </GcsUiContext.Provider>
  );
}

/**
 * Session perdue sans déconnexion demandée : bandeau au-dessus du cockpit, qui reste affiché et continue le suivi.
 * Reconnexion automatique tant que le serveur n'a pas refusé les jetons ; sinon code PIN ou mot de passe.
 */
function LostBanner({ lost, name, onReconnect }: { lost: LostSession; name: string; onReconnect: () => void }) {
  return (
    <div className={`gx-lost${lost.rejected ? ' is-danger' : ''}`} role="alert">
      <span>
        {lost.rejected
          ? <>▲ Session de <b>{name}</b> expirée : reconnectez-vous. Le suivi du vol continue ; rien n'est enregistré ni partagé en attendant.</>
          : <>▲ Connexion au serveur perdue : reconnexion automatique… Le suivi du vol continue ; attendez la reconnexion pour enregistrer le vol (position non partagée en attendant).</>}
      </span>
      <button type="button" className={`gx-btn${lost.rejected ? ' is-warn' : ' is-ghost'}`} onClick={onReconnect}>Se reconnecter</button>
    </div>
  );
}

/** Fenêtre secondaire : la page seule, sous une barre (titre, pilote connecté, fermer) */
function DocLayout({ name }: { name: string }) {
  const loc = useLocation();
  const { section, title } = pageTitle(loc.pathname);
  useEffect(() => { document.title = `${title} · UAV Maintenance GCS`; }, [title]);
  return (
    <div className="gx-doc">
      <header className="gx-doc-bar">
        <img src="./gcs-icon.svg" alt="" width={30} height={30} />
        <div className="gx-doc-title"><small>{section}</small><b>{title}</b></div>
        <span className="gx-doc-user" title="Compte connecté"><span className="gx-avatar is-sm">{initials(name)}</span>{name}</span>
        {isGcsChild() && <button type="button" className="gx-btn" onClick={() => window.close()}>Fermer la fenêtre</button>}
      </header>
      <div className="container" key={loc.pathname}>
        <ErrorBoundary>
          <Suspense fallback={<PageLoading />}><Outlet /></Suspense>
        </ErrorBoundary>
      </div>
    </div>
  );
}

/** Lien vers une page qui n'existe que sur le site complet */
function NotInGcs() {
  const loc = useLocation();
  const navigate = useNavigate();
  const openSite = useCallback(() => { void gcsBridge()?.openSite?.(loc.pathname); }, [loc.pathname]);
  return (
    <div className="gx-doc-empty">
      <h2>Page disponible sur le site</h2>
      <p className="muted">L'application GCS ne contient que le cockpit, la fiche du vol, le CRM et les ordres de travail.</p>
      <div className="gx-actions">
        <button type="button" className="gx-btn is-ghost" onClick={() => navigate(-1)}>← Retour</button>
        <button type="button" className="gx-btn is-primary" onClick={openSite}>Ouvrir dans le navigateur</button>
      </div>
    </div>
  );
}
