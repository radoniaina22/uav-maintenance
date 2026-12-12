import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const isConfigured = Boolean(url && anonKey);

/** refus définitifs du renouvellement de session (jeton révoqué, session supprimée…) : la déconnexion est justifiée */
const REFRESH_REJECTED = new Set([
  'refresh_token_not_found', 'refresh_token_already_used', 'session_not_found', 'session_expired',
  'user_not_found', 'user_banned', 'bad_jwt', 'invalid_credentials',
]);

/** journal local de l'application GCS (sans effet sur le site) ; appel direct pour ne pas charger le lecteur tlog ici */
const gcsJournal = (level: 'info' | 'warn' | 'error', message: string) => {
  try { void (window as { gcs?: { log?: (l: string, m: string) => Promise<boolean> } }).gcs?.log?.(level, message)?.catch(() => undefined); } catch { /* hors application GCS */ }
};

/**
 * Renouvellement de session sur un réseau instable (terrain, 4G) : la bibliothèque d'authentification
 * déconnecte l'utilisateur sur toute réponse d'erreur qu'elle ne classe pas « réseau » (page HTML d'un proxy,
 * 429, 408…), alors que la session est toujours valide côté serveur. Seuls les refus explicites du serveur
 * d'authentification passent ; toute autre réponse d'erreur devient une erreur réseau, réessayée plus tard.
 */
async function resilientFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const refresh = href.includes('/auth/v1/token') && href.includes('grant_type=refresh_token');
  if (!refresh) return fetch(input, init);
  let res: Response;
  try { res = await fetch(input, init); } catch (e) {
    gcsJournal('warn', `Renouvellement de session : réseau indisponible (${(e as Error).message}), réessayé plus tard`);
    throw e;
  }
  // portail captif / proxy : page HTML servie avec un code 200 à la place de la réponse attendue
  if (res.ok) {
    if ((res.headers.get('content-type') ?? '').includes('json')) return res;
    gcsJournal('warn', `Renouvellement de session : réponse non JSON (HTTP ${res.status}, ${res.headers.get('content-type') ?? 'sans type'}), réessayé plus tard`);
    throw new TypeError('Renouvellement de session impossible pour l\'instant (réponse inattendue du réseau)');
  }
  let code: unknown = null;
  try { code = ((await res.clone().json()) as { error_code?: unknown } | null)?.error_code; } catch { /* pas du JSON */ }
  if (typeof code === 'string' && REFRESH_REJECTED.has(code)) {
    gcsJournal('error', `Renouvellement de session refusé par le serveur (HTTP ${res.status}, ${code})`);
    return res;
  }
  gcsJournal('warn', `Renouvellement de session : erreur HTTP ${res.status}${code ? ` (${String(code)})` : ''}, réessayé plus tard`);
  throw new TypeError(`Renouvellement de session impossible pour l'instant (HTTP ${res.status})`);
}

export const supabase = createClient(url || 'http://localhost', anonKey || 'missing-key', {
  auth: { persistSession: true, autoRefreshToken: true },
  global: { fetch: resilientFetch },
});

/** Charge toutes les lignes d'une requête paginée (l'API renvoie 1 000 lignes max par appel) */
export async function fetchAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string; code?: string } | null }>) {
  const SIZE = 1000;
  const out: T[] = [];
  for (let from = 0; ; from += SIZE) {
    const rows = unwrap(await page(from, from + SIZE - 1));
    out.push(...rows);
    if (rows.length < SIZE) return out;
  }
}

/** Lève une erreur lisible si la requête Supabase a échoué, sinon renvoie les données. */
export function unwrap<T>(res: { data: T | null; error: { message: string; code?: string } | null }): T {
  if (res.error) {
    // .single() sans résultat : élément supprimé ou hors du périmètre (drone port) de l'utilisateur
    if (res.error.code === 'PGRST116') throw new Error("Élément introuvable, ou non accessible depuis votre drone port.");
    throw new Error(res.error.message);
  }
  return res.data as T;
}
