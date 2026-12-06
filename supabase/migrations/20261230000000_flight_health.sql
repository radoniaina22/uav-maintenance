-- Santé du drone mesurée pendant le vol (application GCS, lib/tlog/health.ts) et ordres de travail proposés
-- après le vol à partir de ses constats.
--  - flight_health : résumé (vibrations, saturations, EKF, moteurs VTOL) et constats, un par vol enregistré depuis le tlog.
--    Les résumés des vols précédents donnent la signature habituelle des moteurs VTOL d'un drone (MAL2.2 : ESC 5 ≈ +40 %).
--  - work_orders.source_flight_id / source_code : OT créé depuis un constat ; un seul OT par constat et par vol.

create table public.flight_health (
  flight_id  uuid primary key references public.flights(id) on delete cascade,
  summary    jsonb not null check (jsonb_typeof(summary) = 'object' and pg_column_size(summary) <= 64000),
  findings   jsonb not null default '[]'::jsonb check (jsonb_typeof(findings) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
comment on table public.flight_health is 'Santé du drone mesurée en vol (tlog) : résumé et constats proposant des ordres de travail';
create trigger trg_flight_health_updated before update on public.flight_health
  for each row execute function public.set_updated_at();

alter table public.flight_health enable row level security;
create policy fh_select on public.flight_health for select to authenticated
  using (exists (select 1 from public.flights f where f.id = flight_id));
create policy fh_insert on public.flight_health for insert to authenticated
  with check (exists (select 1 from public.flights f where f.id = flight_id and public.can_manage_port(f.drone_port_id)));
create policy fh_update on public.flight_health for update to authenticated
  using (exists (select 1 from public.flights f where f.id = flight_id and public.can_manage_port(f.drone_port_id)))
  with check (exists (select 1 from public.flights f where f.id = flight_id and public.can_manage_port(f.drone_port_id)));
create policy fh_delete on public.flight_health for delete to authenticated
  using (exists (select 1 from public.flights f where f.id = flight_id and public.can_manage_port(f.drone_port_id)));
grant select, insert, update, delete on public.flight_health to authenticated;
grant all on public.flight_health to service_role;

alter table public.work_orders
  add column source_flight_id uuid references public.flights(id) on delete set null,
  add column source_code text;
comment on column public.work_orders.source_flight_id is 'Vol dont un constat de santé a proposé cet OT';
comment on column public.work_orders.source_code is 'Code du constat (atterrissage_dur, vibrations, moteur_6…)';
create unique index work_orders_source_uq on public.work_orders (source_flight_id, source_code) where source_flight_id is not null;
-- le vol source doit être du même drone
alter table public.work_orders add constraint work_orders_source_chk check (source_flight_id is null or source_code is not null);
create or replace function public.work_orders_source_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.source_flight_id is not null and not exists (select 1 from public.flights f where f.id = new.source_flight_id and f.drone_id = new.drone_id) then
    raise exception 'Ce vol ne concerne pas le drone de l''OT';
  end if;
  return new;
end;
$$;
create trigger trg_work_orders_source before insert or update of source_flight_id, drone_id on public.work_orders
  for each row execute function public.work_orders_source_guard();
