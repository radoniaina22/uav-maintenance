import { useCallback, useEffect, useRef, useState } from 'react';
import type { RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { supabase } from './supabase';
import type { LiveFlight } from './types';
import type { WindpathLive } from './windpath';

/** Une ligne sans mise à jour depuis 10 min n'est plus affichée */
export const STALE_MS = 10 * 60_000;
/** Après l'arrivée, la ligne reste visible 2 min puis est supprimée */
const ARRIVED_KEEP_MS = 2 * 60_000;

interface Options {
  /** drone port affiché ('' = tous, admin) */
  portId: string;
  /** drone choisi pour ce laptop ('' = position non partagée) */
  droneId: string;
  dronePortId: string | null;
  droneCode: string | null;
  userId: string;
  ready: boolean;
  post: (msg: Record<string, unknown>) => void;
}

/**
 * Vols en cours (table live_flights) : chargement puis temps réel Supabase, par user_id.
 * `portId` = drone port affiché ('' = tous ceux que la base laisse voir : RLS).
 */
export function useLiveFlights(portId: string): Record<string, LiveFlight> {
  const [flights, setFlights] = useState<Record<string, LiveFlight>>({});
  // vols en cours : chargement puis temps réel
  useEffect(() => {
    let alive = true;
    const keep = (f: LiveFlight) => setFlights((s) => ({ ...s, [f.user_id]: f }));
    const drop = (id: string | undefined) => { if (id) setFlights((s) => { const n = { ...s }; delete n[id]; return n; }); };
    // relecture complète au départ puis toutes les 20 s : le temps réel peut décrocher sur un réseau instable
    // (canal fermé, événements perdus) ; sans elle, un vol apparu pendant la coupure restait invisible
    const load = () => {
      let q = supabase.from('live_flights').select('*').gt('updated_at', new Date(Date.now() - STALE_MS).toISOString());
      if (portId) q = q.eq('drone_port_id', portId);
      void q.then(({ data, error }) => {
        if (alive && !error) setFlights(Object.fromEntries(((data ?? []) as LiveFlight[]).map((f) => [f.user_id, f])));
      });
    };
    load();
    const poll = window.setInterval(load, 20_000);
    const filter = portId ? { filter: `drone_port_id=eq.${portId}` } : {};
    const onRow = (p: RealtimePostgresChangesPayload<LiveFlight>) => { if (p.new && 'user_id' in p.new) keep(p.new as LiveFlight); };
    const ch = supabase.channel(`live-flights-${portId || 'all'}-${Math.random().toString(36).slice(2, 8)}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'live_flights', ...filter }, onRow)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'live_flights', ...filter }, onRow)
      // suppressions : non filtrables par colonne, seule la clé (user_id) est transmise
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'live_flights' },
        (p: RealtimePostgresChangesPayload<LiveFlight>) => drop((p.old as Partial<LiveFlight>)?.user_id))
      // (ré)abonnement réussi : relecture immédiate pour rattraper ce qui a changé pendant la coupure
      .subscribe((status) => { if (status === 'SUBSCRIBED') load(); });
    return () => { alive = false; window.clearInterval(poll); void supabase.removeChannel(ch); };
  }, [portId]);

  return flights;
}

/**
 * Vols en cours du drone port (table live_flights, temps réel Supabase) :
 *  - partage l'état du vol de ce laptop, reçu de la passerelle WindPath (`share`) ;
 *  - reçoit les vols des autres laptops et les transmet à WindPath (message `traffic`).
 * La visibilité par drone port est assurée par la base (RLS), pas par ce filtre.
 */
export function useLiveTraffic({ portId, droneId, dronePortId, droneCode, userId, ready, post }: Options) {
  const flights = useLiveFlights(portId);
  const [shared, setShared] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [hasMission, setHasMission] = useState(false);
  const busy = useRef(false);
  const lastLive = useRef<WindpathLive | null>(null);
  const ownRow = useRef<LiveFlight | null>(null);
  ownRow.current = flights[userId] ?? null;
  /** l'application GCS de ce compte partage la position GPS du drone : elle a la priorité */
  const gpsActive = () => ownRow.current?.source === 'gps' && Date.now() - Date.parse(ownRow.current.updated_at) < 30000;
  const arrivedAt = useRef<number | null>(null);

  const removeOwn = useCallback(async () => {
    await supabase.from('live_flights').delete().eq('user_id', userId).eq('source', 'windpath');
    setShared(false);
  }, [userId]);

  /** état du vol envoyé par la passerelle (null = aucune mission) */
  const share = useCallback(async (live: WindpathLive | null) => {
    lastLive.current = live;
    setHasMission(Boolean(live));
    if (!droneId || !dronePortId || busy.current || gpsActive()) return;
    busy.current = true;
    try {
      if (live?.status === 'arrive') arrivedAt.current ??= Date.now();
      else arrivedAt.current = null;
      if (!live || (arrivedAt.current && Date.now() - arrivedAt.current > ARRIVED_KEEP_MS)) { await removeOwn(); return; }
      const { error } = await supabase.from('live_flights')
        .upsert({ ...live, user_id: userId, drone_id: droneId, drone_port_id: dronePortId, source: 'windpath', battery_pct: null }, { onConflict: 'user_id' });
      if (error) { setShared(false); setShareError(`Position non partagée : ${error.message}`); }
      else { setShared(true); setShareError(null); }
    } finally {
      busy.current = false;
    }
  }, [droneId, dronePortId, userId, removeOwn]);

  // changement de drone : nouvelle ligne tout de suite, ou retrait si plus de drone choisi
  useEffect(() => {
    if (!droneId) { void removeOwn(); return; }
    if (lastLive.current) void share(lastLive.current);
  }, [droneId]); // eslint-disable-line react-hooks/exhaustive-deps

  // autres vols transmis à WindPath (et toutes les 5 s, pour l'âge du signal)
  const reason = !droneId ? 'Position non partagée : choisissez le drone dans la barre de la page.'
    : shareError ?? (!hasMission ? 'Position non partagée : aucune mission chargée.' : null);
  useEffect(() => {
    if (!ready) return;
    const send = () => post({
      type: 'traffic',
      flights: Object.values(flights).filter((f) => f.user_id !== userId && Date.now() - Date.parse(f.updated_at) < STALE_MS),
      self: { sharing: shared && !reason, droneCode, reason },
    });
    send();
    const t = window.setInterval(send, 5000);
    return () => window.clearInterval(t);
  }, [flights, ready, shared, reason, droneCode, userId, post]);

  const others = Object.values(flights).filter((f) => f.user_id !== userId && Date.now() - Date.parse(f.updated_at) < STALE_MS);
  return { share, sharing: shared && !reason, reason, others };
}

/** État du vol envoyé par l'application GCS (position GPS réelle du drone) */
export interface GpsLive {
  status: 'sol' | 'vol' | 'arrive';
  lat: number | null;
  lon: number | null;
  altitude_m: number | null;
  heading_deg: number | null;
  ground_speed_ms: number | null;
  phase: string | null;
  next_label: string | null;
  next_eta: string | null;
  delay_s: number | null;
  takeoff_at: string | null;
  landing_eta: string | null;
  /** heure du largage : réelle si passé, sinon estimée */
  drop_eta: string | null;
  mission_name: string | null;
  route: [number, number, number | null][] | null;
  drop_index: number | null;
  battery_pct: number | null;
}

/**
 * Application GCS : partage la position GPS du drone avec le drone port (table live_flights, source 'gps'),
 * toutes les 5 s tant que `live` est fourni ; la ligne est retirée 2 min après l'atterrissage ou à l'arrêt.
 * Elle remplace celle de la page Planification du même compte pendant le vol.
 * `stale` = télémétrie perdue : la ligne n'est plus rafraîchie (ni retirée). Sinon la base lui donnerait l'heure
 * du moment et les autres portables prendraient une position figée pour une position suivie en direct ;
 * là, son âge augmente et leur radar l'affiche comme signal ancien.
 */
export function useGpsShare({ enabled, userId, droneId, dronePortId, live, stale = false }: {
  enabled: boolean; userId: string; droneId: string; dronePortId: string | null; live: GpsLive | null; stale?: boolean;
}) {
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const latest = useRef<GpsLive | null>(live);
  latest.current = live;
  const staleRef = useRef(stale);
  staleRef.current = stale;
  const arrivedAt = useRef<number | null>(null);
  const active = enabled && !!droneId && !!dronePortId;

  useEffect(() => {
    if (!active) return;
    let busy = false, alive = true;
    const remove = async () => {
      await supabase.from('live_flights').delete().eq('user_id', userId).eq('source', 'gps');
      if (alive) setSharing(false);
    };
    const tick = async () => {
      if (busy || staleRef.current) return;
      busy = true;
      try {
        const l = latest.current;
        if (l?.status === 'arrive') arrivedAt.current ??= Date.now(); else arrivedAt.current = null;
        if (!l || (arrivedAt.current && Date.now() - arrivedAt.current > ARRIVED_KEEP_MS)) { await remove(); return; }
        const { error: e } = await supabase.from('live_flights')
          .upsert({ user_id: userId, drone_id: droneId, drone_port_id: dronePortId, source: 'gps', ...l }, { onConflict: 'user_id' });
        if (!alive) return;
        setError(e ? `Position non partagée : ${e.message}` : null);
        setSharing(!e);
      } finally {
        busy = false;
      }
    };
    void tick();
    const t = window.setInterval(() => void tick(), 5000);
    return () => { alive = false; window.clearInterval(t); void remove(); };
  }, [active, userId, droneId, dronePortId]);

  return { sharing: active && sharing, error: active ? error : null };
}
