-- =====================================================================
-- Application GCS (page Pilotage) : vols créés depuis le tlog
--  * drones.autopilot_uid / mavlink_sysid : association drone ↔ autopilote gardée en base
--    (plus seulement sur le laptop) ; renseignée depuis la page Pilotage par link_autopilot().
--  * flights.source ('manuel' / 'tlog') et flights.tlog_key (clé unique du vol dans le tlog :
--    autopilote + heure de décollage) : un même vol ne peut être créé deux fois, même si
--    l'envoi est rejoué (file d'attente hors ligne) ou fait depuis deux postes.
--  * save_tlog_flight() : création idempotente (save_flight + source + clé) ; un vol déjà
--    saisi à la main (même drone, même jour, décollage à 2 min près) est renvoyé tel quel.
--  * live_flights.source : 'windpath' (position recalée, page Planification) ou 'gps'
--    (position réelle du drone, application GCS).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Autopilote des drones
-- ---------------------------------------------------------------------
alter table public.drones
  add column autopilot_uid text check (autopilot_uid is null or autopilot_uid ~ '^[0-9A-F]{8}( [0-9A-F]{8}){2}$'),
  add column mavlink_sysid smallint check (mavlink_sysid is null or mavlink_sysid between 1 and 255);
comment on column public.drones.autopilot_uid is 'Identifiant de la carte de vol (message « CubeOrangePlus … » au démarrage), renseigné par l''application GCS';
comment on column public.drones.mavlink_sysid is 'Identifiant MAVLink (SYSID_THISMAV) vu par l''application GCS';
create unique index drones_autopilot_uid_key on public.drones (autopilot_uid) where autopilot_uid is not null;

-- Association faite depuis la page Pilotage par un compte du drone port du drone (pilotes compris) :
-- seules ces deux colonnes sont modifiées, la carte est retirée d'un autre drone si elle y était.
create or replace function public.link_autopilot(p_drone uuid, p_uid text, p_sysid int)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_port uuid;
begin
  select drone_port_id into v_port from drones where id = p_drone;
  if not found then raise exception 'Drone introuvable'; end if;
  if not public.can_manage_port(v_port) then
    raise exception 'Ce drone n''appartient pas à votre drone port';
  end if;
  if p_uid is null and p_sysid is null then return; end if;
  if p_uid is not null then
    update drones set autopilot_uid = null where autopilot_uid = p_uid and id <> p_drone;
  end if;
  update drones set
    autopilot_uid = coalesce(p_uid, autopilot_uid),
    mavlink_sysid = coalesce(p_sysid::smallint, mavlink_sysid)
  where id = p_drone;
end;
$$;
revoke all on function public.link_autopilot(uuid, text, int) from public, anon;
grant execute on function public.link_autopilot(uuid, text, int) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 2. Vols créés depuis le tlog
-- ---------------------------------------------------------------------
alter table public.flights
  add column source text not null default 'manuel' check (source in ('manuel', 'tlog')),
  add column tlog_key text check (tlog_key is null or length(tlog_key) between 8 and 120);
comment on column public.flights.source is 'Origine du vol : saisie manuelle ou application GCS (tlog)';
comment on column public.flights.tlog_key is 'Clé du vol dans le tlog (autopilote + décollage) : empêche un double enregistrement';
create unique index flights_tlog_key_key on public.flights (tlog_key) where tlog_key is not null;

-- Renvoie {id, created} : created = false si le vol existait déjà (même clé, ou saisi à la main)
create or replace function public.save_tlog_flight(p_key text, p_data jsonb, p_pilot_ids uuid[])
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id uuid;
  r flights;
begin
  if p_key is null or length(p_key) < 8 then
    raise exception 'Clé du vol tlog manquante';
  end if;
  -- deux envois simultanés de la même clé : le second attend le premier puis le retrouve
  perform pg_advisory_xact_lock(hashtext('tlog:' || p_key));

  select id into v_id from flights where tlog_key = p_key;
  if v_id is not null then
    return jsonb_build_object('id', v_id, 'created', false);
  end if;

  r := jsonb_populate_record(null::flights, p_data);
  select f.id into v_id
  from flights f
  where f.drone_id = r.drone_id and f.flight_date = r.flight_date and f.tlog_key is null
    and abs(extract(epoch from (f.takeoff_time - r.takeoff_time))) <= 120
  order by abs(extract(epoch from (f.takeoff_time - r.takeoff_time)))
  limit 1;
  if v_id is not null then
    return jsonb_build_object('id', v_id, 'created', false, 'manual', true);
  end if;

  v_id := public.save_flight(null, p_data, p_pilot_ids);
  update flights set source = 'tlog', tlog_key = p_key where id = v_id;
  return jsonb_build_object('id', v_id, 'created', true);
end;
$$;
revoke all on function public.save_tlog_flight(text, jsonb, uuid[]) from public, anon;
grant execute on function public.save_tlog_flight(text, jsonb, uuid[]) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 3. Vols en cours : position GPS de l'application GCS
-- ---------------------------------------------------------------------
alter table public.live_flights
  add column source text not null default 'windpath' check (source in ('windpath', 'gps')),
  add column battery_pct real check (battery_pct is null or battery_pct between -50 and 150);
comment on column public.live_flights.source is 'windpath = position recalée sur le plan (Planification), gps = position réelle (application GCS)';
comment on column public.live_flights.battery_pct is 'Énergie restante projetée à l''atterrissage (% du pack), application GCS';
grant select, insert, update, delete on public.live_flights to authenticated;
