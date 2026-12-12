// Trafic entre les portables GCS d'un même drone port par le réseau local (application Windows 0.6.4+).
// Chaque cockpit diffuse la position GPS de son drone toutes les secondes (et un signe de vie toutes les 5 s) ;
// les positions reçues sont fusionnées avec celles du serveur (live_flights) : la plus récente gagne, par drone.
// Sans internet, l'alerte de trafic continue ainsi de fonctionner entre les portables du drone port.
import { useEffect, useRef, useState } from 'react';
import { gcsBridge } from './tlog/source';
import type { GpsLive } from './liveTraffic';
import type { LiveFlight } from './types';

const POS_MS = 1000;
const HELLO_MS = 5000;
/** un autre GCS est « entendu » s'il a envoyé quelque chose depuis ce délai */
const PEER_MS = 30_000;
/** une position reçue n'est plus affichée au-delà (comme les lignes du serveur) */
const KEEP_MS = 10 * 60_000;

interface LanMsg {
  kind: 'pos' | 'hello';
  instance: string;
  port: string | null;
  droneId: string | null;
  droneCode: string | null;
  /** âge de la position au moment de l'envoi (ms) : l'âge chez le récepteur ne dépend pas des horloges des deux portables */
  dataAgeMs?: number;
  live?: GpsLive;
  receivedAt: number;
}

/** Diffusion de notre position (et d'un signe de vie) aux autres portables du réseau local */
export function useLanBroadcast({ enabled, live, droneId, droneCode, portId, dataAt }: {
  /** position partageable : suivi en direct, hors mode essai, liaison télémétrie active */
  enabled: boolean; live: GpsLive | null; droneId: string; droneCode: string | null; portId: string | null;
  /** heure de la dernière donnée du drone (ms) */
  dataAt: number | null;
}) {
  const latest = useRef({ enabled, live, droneId, droneCode, portId, dataAt });
  latest.current = { enabled, live, droneId, droneCode, portId, dataAt };
  useEffect(() => {
    const b = gcsBridge();
    if (!b?.lanSend) return;
    let lastHello = 0;
    let arrivedAt: number | null = null;
    const t = window.setInterval(() => {
      const c = latest.current;
      const now = Date.now();
      const base = { port: c.portId, droneId: c.droneId || null, droneCode: c.droneCode };
      // posé : position encore diffusée 2 min (comme la ligne du serveur), puis seulement le signe de vie
      if (c.live?.status === 'arrive') arrivedAt ??= now; else arrivedAt = null;
      const landedLong = arrivedAt !== null && now - arrivedAt > 120_000;
      if (c.enabled && !landedLong && c.live && c.droneId && c.portId && c.live.lat != null && c.live.lon != null) {
        // la route n'est pas envoyée (taille d'un paquet UDP) : le serveur la fournit quand internet est là
        const { route: _route, ...live } = c.live;
        void b.lanSend!({ ...base, kind: 'pos', dataAgeMs: c.dataAt != null ? Math.max(0, now - c.dataAt) : 0, live: { ...live, route: null } }).catch(() => undefined);
      } else if (now - lastHello >= HELLO_MS) {
        lastHello = now;
        void b.lanSend!({ ...base, kind: 'hello' }).catch(() => undefined);
      }
    }, POS_MS);
    return () => window.clearInterval(t);
  }, []);
}

/** Positions reçues des autres portables du même drone port, au format des lignes live_flights */
export function useLanTraffic(portId: string | null): { flights: LiveFlight[]; peers: number; available: boolean } {
  const [msgs, setMsgs] = useState<Record<string, LanMsg>>({});
  const [, setTick] = useState(0);
  const available = !!gcsBridge()?.onLan;
  useEffect(() => {
    const b = gcsBridge();
    if (!b?.onLan) return;
    const off = b.onLan((m) => {
      if (typeof m.instance !== 'string' || (m.kind !== 'pos' && m.kind !== 'hello')) return;
      setMsgs((s) => ({ ...s, [m.instance]: m as unknown as LanMsg }));
    });
    // ré-affichage régulier : âge des positions, GCS qui ne sont plus entendus
    const t = window.setInterval(() => setTick((x) => x + 1), 5000);
    return () => { off(); window.clearInterval(t); };
  }, []);
  const now = Date.now();
  const same = Object.values(msgs).filter((m) => !portId || !m.port || m.port === portId);
  const peers = same.filter((m) => now - m.receivedAt < PEER_MS).length;
  const flights = same
    .filter((m) => m.kind === 'pos' && m.live && m.droneId && m.port && now - m.receivedAt < KEEP_MS)
    .map((m): LiveFlight => ({
      ...m.live!,
      user_id: `lan:${m.instance}`,
      drone_id: m.droneId!,
      drone_port_id: m.port!,
      drone_code: m.droneCode ?? '?',
      pilot_name: null,
      source: 'gps',
      via: 'lan',
      updated_at: new Date(m.receivedAt - (m.dataAgeMs ?? 0)).toISOString(),
    }));
  return { flights, peers, available };
}

/** Fusion serveur + réseau local : une ligne par drone, la plus récente (les lignes sans drone commun restent) */
export function mergeTraffic(server: LiveFlight[], lan: LiveFlight[]): LiveFlight[] {
  const byDrone = new Map<string, LiveFlight>();
  for (const f of [...server, ...lan]) {
    const prev = byDrone.get(f.drone_id);
    if (!prev || Date.parse(f.updated_at) > Date.parse(prev.updated_at)) {
      // garder la route et le nom du pilote du serveur quand la position du réseau local est plus récente
      byDrone.set(f.drone_id, prev && f.via === 'lan' ? { ...f, route: prev.route, pilot_name: prev.pilot_name, drop_index: prev.drop_index } : f);
    }
  }
  return [...byDrone.values()];
}
