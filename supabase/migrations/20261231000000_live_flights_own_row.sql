-- =====================================================================
-- Vols en cours (live_flights) : une ligne restée sur un ancien drone port bloquait le partage.
--
-- Incident du 14/12/2026 : MAL2.2 n'apparaissait jamais dans le trafic. Le compte du portable (Criado) avait
-- gardé une ligne du 04/12 rattachée à Ranomafana ; le pilote ayant changé de drone port, la règle de lecture
-- (drone port du compte) ne lui montrait plus sa propre ligne. Or un upsert (insert … on conflict do update)
-- et un delete ne touchent que les lignes visibles : chaque envoi du cockpit était refusé
-- (« new row violates row-level security policy ») et l'effacement ne faisait rien.
--  1. Chacun voit toujours sa propre ligne (pour la remplacer ou l'effacer), en plus de celles de son drone port.
--  2. Les lignes non rafraîchies depuis 6 h sont effacées chaque heure (onglet fermé, portable éteint en vol…).
-- =====================================================================

drop policy if exists lf_select on public.live_flights;
create policy lf_select on public.live_flights for select to authenticated
  using (user_id = auth.uid() or public.is_admin() or drone_port_id = public.my_drone_port_id());

grant select, insert, update, delete on public.live_flights to authenticated;

-- nettoyage des lignes abandonnées (aucun vol ne dure 6 h)
create or replace function public.live_flights_cleanup()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
begin
  delete from public.live_flights where updated_at < now() - interval '6 hours';
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function public.live_flights_cleanup() from public, anon, authenticated;

select cron.unschedule('vols-en-cours-nettoyage') where exists (select 1 from cron.job where jobname = 'vols-en-cours-nettoyage');
select cron.schedule('vols-en-cours-nettoyage', '7 * * * *', 'select public.live_flights_cleanup()');
