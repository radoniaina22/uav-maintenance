// Application Windows GCS : détection, et pilotes mémorisés sur le poste (changement de compte après l'atterrissage).
// Les jetons de session sont gardés par le processus Electron (chiffrés par Windows) avec un code PIN haché ;
// la page ne voit jamais le code stocké, seulement « bon » (jetons rendus) ou « faux ».
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { supabase } from './supabase';
import { gcsBridge } from './tlog/source';
import type { GcsAccount } from './tlog/source';

export type { GcsAccount };

/** vrai dans l'application Windows GCS (preload Electron présent) */
export const isGcsApp = (): boolean => !!gcsBridge();
/** fenêtre secondaire (fiche du vol, CRM, OT, vérification des vols) ouverte depuis le cockpit, ou vérification cachée */
export const isGcsChild = (): boolean => typeof window !== 'undefined' && (!!window.opener || window.location.hash.startsWith('#/verification'));
/** la version de l'application sait mémoriser les comptes (0.6+) */
export const canRememberAccounts = (): boolean => !!gcsBridge()?.accountSave;

export function useGcsAccounts() {
  const [list, setList] = useState<GcsAccount[] | null>(null);
  const reload = useCallback(async () => {
    const b = gcsBridge();
    try { setList(b?.accounts ? await b.accounts() : []); } catch { setList([]); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  return { list, reload };
}

const tokensOf = (s: Session) => ({ access_token: s.access_token, refresh_token: s.refresh_token });

/** jetons renouvelés par Supabase : le poste garde toujours le dernier (ignoré si le compte n'est pas mémorisé) */
export async function syncTokens(s: Session, extra?: { name?: string; pilotId?: string | null; portName?: string | null }) {
  try { await gcsBridge()?.accountTokens?.({ userId: s.user.id, tokens: tokensOf(s), ...extra }); } catch { /* sans effet sur la session */ }
}

/** mémorise le compte connecté sur ce poste avec son code PIN (ou change le code) */
export async function rememberAccount(a: { name: string; pilotId: string | null; portName: string | null }, pin: string) {
  const { data } = await supabase.auth.getSession();
  const s = data.session;
  if (!s) throw new Error('Aucune session');
  const b = gcsBridge();
  if (!b?.accountSave) throw new Error('Version de l\'application trop ancienne');
  await b.accountSave({ userId: s.user.id, email: s.user.email ?? '', name: a.name, pilotId: a.pilotId, portName: a.portName, pin, tokens: tokensOf(s) });
}

/**
 * Avant de quitter le compte connecté : jetons à jour sur le poste, position partagée retirée
 * (sinon le radar des collègues garde un vol fantôme ; le nouveau compte ne pourrait pas l'effacer),
 * fenêtres secondaires fermées (elles appartiennent à l'ancien compte).
 */
export async function leaveAccount() {
  const { data } = await supabase.auth.getSession();
  const s = data.session;
  if (s) {
    await syncTokens(s);
    try { await supabase.from('live_flights').delete().eq('user_id', s.user.id); } catch { /* hors ligne : la ligne expirera */ }
  }
  try { await gcsBridge()?.closeOthers?.(); } catch { /* rien à fermer */ }
}

export type SwitchResult = { ok: true } | { ok: false; message: string; needPassword?: boolean };

/** passe au compte d'un pilote mémorisé (code PIN vérifié par le processus Electron) */
export async function switchAccount(userId: string, pin: string): Promise<SwitchResult> {
  const b = gcsBridge();
  if (!b?.accountUnlock) return { ok: false, needPassword: true, message: 'Version de l\'application trop ancienne' };
  const r = await b.accountUnlock(userId, pin);
  if (!r.ok) return r;
  await leaveAccount();
  const { error } = await supabase.auth.setSession(r.tokens);
  // hors ligne : le serveur n'a pas pu vérifier la session ; le jeton du poste reste valable (ne pas l'effacer)
  if (error && isNetworkAuthError(error)) {
    return { ok: false, message: 'Pas de connexion au serveur : le changement de pilote demande internet. Réessayez au retour du réseau.' };
  }
  if (error) {
    await b.accountExpire?.(userId);
    return { ok: false, needPassword: true, message: 'Session expirée sur ce poste : saisissez le mot de passe' };
  }
  return { ok: true };
}

/** connexion par mot de passe (premier passage sur ce poste, ou session expirée) */
export async function passwordSignIn(email: string, password: string): Promise<string | null> {
  await leaveAccount();
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (!error) return null;
  return error.message === 'Invalid login credentials' ? 'Email ou mot de passe incorrect.'
    : /not confirmed/i.test(error.message) ? 'Email non confirmé : cliquez sur le lien reçu par email.' : error.message;
}

let loggingOut = false;
/** vrai pendant une déconnexion demandée par le pilote (sinon une fin de session est une perte, rattrapée par GcsApp) */
export const isLoggingOut = () => loggingOut;

/**
 * Déconnexion complète : le compte est aussi retiré de ce poste. Portée locale : la déconnexion par défaut
 * (globale) fermerait aussi les sessions du même compte sur l'autre portable ou le téléphone, en plein vol.
 */
export async function logoutAndForget() {
  const { data } = await supabase.auth.getSession();
  const id = data.session?.user.id;
  await leaveAccount();
  if (id) { try { await gcsBridge()?.accountForget?.(id); } catch { /* déjà retiré */ } }
  loggingOut = true;
  try { await supabase.auth.signOut({ scope: 'local' }); } finally { loggingOut = false; }
}

/** échec réseau de l'authentification (hors ligne, serveur injoignable) : rien n'est refusé, on réessaiera */
export const isNetworkAuthError = (e: { name?: string; status?: number } | null) =>
  !!e && (e.name === 'AuthRetryableFetchError' || e.status === 0);

/**
 * Session gardée sur le poste, lue directement : au démarrage sans internet avec un jeton expiré,
 * la bibliothèque répond « aucune session » alors que la session existe encore (renouvellement impossible).
 */
export function storedSession(): Session | null {
  try {
    const key = (supabase.auth as unknown as { storageKey?: string }).storageKey;
    const s = key ? JSON.parse(localStorage.getItem(key) ?? 'null') as Session | null : null;
    return s?.access_token && s.refresh_token && s.user?.id ? s : null;
  } catch { return null; }
}

/** refus définitif du serveur d'authentification : inutile de réessayer avec ces jetons */
export const isSessionRejected = (e: { code?: string; status?: number; name?: string } | null) =>
  !!e && (e.name === 'AuthSessionMissingError'
    || ['refresh_token_not_found', 'refresh_token_already_used', 'session_not_found', 'session_expired', 'user_not_found', 'user_banned'].includes(e.code ?? ''));

export const initials = (name: string) =>
  name.split(/[\s.@_-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

// ---------------------------------------------------------------------------------------------
// Commandes du compte, fournies par GcsApp au cockpit (null sur le site web)

export interface GcsUi {
  accounts: GcsAccount[];
  /** compte connecté, s'il est mémorisé sur ce poste */
  current: GcsAccount | null;
  /** ouvre le choix du pilote ; `target` = commandant à présélectionner, `warn` = avertissement à confirmer */
  openSwitch(opts?: { target?: { pilotId: string; name: string } | null; warn?: string | null }): void;
  /** mémoriser ce compte / changer son code */
  openPin(): void;
  logout(): void;
}

export const GcsUiContext = createContext<GcsUi | null>(null);
export const useGcsUi = () => useContext(GcsUiContext);
