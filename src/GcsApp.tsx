// Application Windows GCS : uniquement le cockpit (Pilotage) et les pages utiles juste après un vol
// (fiche du vol, CRM à signer, OT créé depuis un constat), ouvertes dans des fenêtres secondaires.
// Le reste du site s'ouvre dans le navigateur. Les pilotes se succèdent au sol avec un code PIN (lib/gcs.ts).
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import type { Session } from '@supabase/supabase-js';
import { isConfigured, supabase } from './lib/supabase';
import { AppProvider, useApp } from './lib/app';
import { GcsUiContext, initials, isGcsChild, logoutAndForget, rememberAccount, syncTokens, useGcsAccounts } from './lib/gcs';
import type { GcsUi } from './lib/gcs';
import { gcsBridge } from './lib/tlog/source';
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

/** « ne pas mémoriser » choisi pour ce compte : on ne redemande pas jusqu'à la fermeture de l'application */
const SKIP_KEY = 'uav.gcs.noRemember';
const skipped = (id: string) => { try { return (sessionStorage.getItem(SKIP_KEY) ?? '').split(',').includes(id); } catch { return false; } };
const skip = (id: string) => { try { sessionStorage.setItem(SKIP_KEY, `${sessionStorage.getItem(SKIP_KEY) ?? ''},${id}`); } catch { /* stockage indisponible */ } };

export default function GcsApp() {
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [passwordLogin, setPasswordLogin] = useState(false);
  const accounts = useGcsAccounts();

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      // rotation des jetons : le poste garde le dernier, sinon le prochain retour à ce compte échouerait
      if (s && (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN')) void syncTokens(s);
      if (!s) setPasswordLogin(false);
      void accounts.reload();
    });
    return () => sub.subscription.unsubscribe();
  }, [accounts.reload]);

  if (!isConfigured) return <div className="center-screen"><div className="card narrow"><h1>Configuration manquante</h1></div></div>;
  if (session === undefined || accounts.list === null) return <div className="gx-screen">Chargement…</div>;
  if (!session) {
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
    <AppProvider session={session}>
      <GcsShell accounts={accounts.list} reloadAccounts={accounts.reload} />
    </AppProvider>
  );
}

function GcsShell({ accounts, reloadAccounts }: { accounts: GcsUi['accounts']; reloadAccounts: () => Promise<void> }) {
  const { session, pilot, myPort } = useApp();
  const userId = session.user.id;
  const name = pilot?.full_name?.trim() || (session.user.user_metadata as { full_name?: string } | null)?.full_name || session.user.email || 'Pilote';
  const current = accounts.find((a) => a.userId === userId) ?? null;
  const child = isGcsChild();
  const [picker, setPicker] = useState<{ target?: { pilotId: string; name: string } | null; warn?: string | null } | null>(null);
  const [pin, setPin] = useState<'offer' | 'change' | null>(null);

  // nom, fiche pilote et drone port à jour sur le poste
  useEffect(() => {
    if (current) void syncTokens(session, { name, pilotId: pilot?.id ?? null, portName: myPort?.name ?? null }).then(reloadAccounts);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, current?.userId, name, pilot?.id, myPort?.name]);

  // compte changé (code PIN ou mot de passe) : la fenêtre de choix du pilote a fait son travail
  useEffect(() => { setPicker(null); }, [userId]);

  // première connexion de ce compte sur le poste : proposer de le mémoriser avec un code PIN
  useEffect(() => {
    if (child || current || skipped(userId) || !gcsBridge()?.accountSave) return;
    setPin('offer');
  }, [child, current, userId]);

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
      {picker && (
        <AccountPicker modal accounts={accounts} currentUserId={userId} target={picker.target} warn={picker.warn}
          onCancel={() => setPicker(null)} onDone={() => setPicker(null)} />
      )}
      {pin && (
        <PinSetup name={name} change={pin === 'change'} onSave={savePin}
          onSkip={() => { if (pin === 'offer') skip(userId); setPin(null); }} />
      )}
    </GcsUiContext.Provider>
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
