// Journal local de l'application GCS (fichier par jour dans le dossier de l'application, voir desktop/main.cjs).
// Sert à comprendre un incident de terrain après coup. Sans effet sur le site web.
// Ne jamais y écrire de jeton, de code PIN ni de mot de passe.
import { gcsBridge } from './tlog/source';

export type LogLevel = 'info' | 'warn' | 'error';

export function gcsLog(level: LogLevel, message: string) {
  const b = gcsBridge();
  if (!b?.log) return;
  try { void b.log(level, message).catch(() => undefined); } catch { /* ancienne version de l'application */ }
}

/** erreurs non rattrapées de la page : au journal (une seule installation par fenêtre) */
let installed = false;
export function logPageErrors() {
  if (installed || !gcsBridge()?.log) return;
  installed = true;
  window.addEventListener('error', (e) => gcsLog('error', `Erreur page : ${e.message} (${e.filename?.split('/').pop() ?? ''}:${e.lineno})`));
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason as { message?: string } | string | undefined;
    gcsLog('error', `Promesse rejetée : ${typeof r === 'string' ? r : r?.message ?? String(r)}`);
  });
  window.addEventListener('online', () => gcsLog('info', 'Réseau : connexion internet retrouvée'));
  window.addEventListener('offline', () => gcsLog('warn', 'Réseau : connexion internet perdue'));
}
