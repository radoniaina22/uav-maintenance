// Application GCS : copie locale des données nécessaires au cockpit (contexte du compte, drones, préparation du vol),
// pour démarrer et préparer un vol sans internet. Chaque chargement réussi met la copie à jour ; en cas d'échec,
// la dernière copie est servie et signalée (pied du cockpit : « données hors ligne du … »).
// Sans effet sur le site web : les chargements y passent directement.
import { useEffect, useState } from 'react';

const PREFIX = 'uav.gcs.cache.';
const EVENT = 'uav-gcs-offline-cache';
/** au-delà, une copie n'est plus servie (drones, packs ou équipage trop anciens) */
const MAX_AGE_MS = 30 * 86400e3;

type Gcs = { log?: (level: string, message: string) => Promise<boolean> };
const gcs = (): Gcs | null => (typeof window !== 'undefined' ? (window as { gcs?: Gcs }).gcs ?? null : null);

/** copies servies en ce moment à la place des données en ligne : clé → date de la copie */
const used = new Map<string, number>();
const changed = () => { try { window.dispatchEvent(new Event(EVENT)); } catch { /* hors navigateur */ } };

/**
 * Charge avec `loader` ; dans l'application GCS, garde le résultat sur le poste et le ressert si le chargement échoue
 * (hors ligne, serveur injoignable). Les données doivent être sérialisables en JSON.
 */
export async function cachedLoad<T>(key: string, loader: () => Promise<T>): Promise<T> {
  if (!gcs()) return loader();
  try {
    const value = await loader();
    try { localStorage.setItem(PREFIX + key, JSON.stringify({ at: Date.now(), value })); } catch { /* stockage plein */ }
    if (used.delete(key)) changed();
    return value;
  } catch (e) {
    let copy: { at: number; value: T } | null = null;
    try { copy = JSON.parse(localStorage.getItem(PREFIX + key) ?? 'null'); } catch { copy = null; }
    if (!copy || Date.now() - copy.at > MAX_AGE_MS) throw e;
    if (!used.has(key)) {
      const when = new Date(copy.at + 3 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
      try { void gcs()?.log?.('warn', `Données hors ligne (${key.split('.')[0]}) : copie du ${when} utilisée (${e instanceof Error ? e.message : String(e)})`)?.catch(() => undefined); } catch { /* ancienne appli */ }
    }
    used.set(key, copy.at);
    changed();
    return copy.value;
  }
}

/** date de la plus ancienne copie locale servie en ce moment (null = tout vient du serveur) */
export function useOfflineSince(): number | null {
  const oldest = () => (used.size ? Math.min(...used.values()) : null);
  const [since, setSince] = useState<number | null>(oldest);
  useEffect(() => {
    const on = () => setSince(oldest());
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return since;
}
