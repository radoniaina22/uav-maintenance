-- Transfert groupé de pièces de rechange vers un autre drone port (page « Transfert groupé », scan des étiquettes).
-- Tout ou rien : si une seule pièce est refusée, aucune n'est transférée (le message cite son code).
-- Mêmes règles que transfer_part : pièce non montée (stock ou quarantaine), drone port d'origine géré par l'utilisateur,
-- destination différente du drone port de la pièce. Un événement « transfert » est écrit pour chaque pièce.

create or replace function public.transfer_parts(p_parts uuid[], p_to_port uuid, p_reason text default null)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_part parts%rowtype;
  v_count integer := 0;
  v_id uuid;
begin
  if p_parts is null or cardinality(p_parts) = 0 then raise exception 'Aucune pièce à transférer'; end if;
  if p_to_port is null then raise exception 'Choisissez le drone port de destination'; end if;
  if not exists (select 1 from drone_ports where id = p_to_port) then raise exception 'Drone port de destination introuvable'; end if;
  perform set_config('app.part_op', 'on', true);
  for v_id in select distinct unnest(p_parts) loop
    select * into v_part from parts where id = v_id for update;
    if not found then raise exception 'Pièce introuvable'; end if;
    if not can_manage_port(v_part.drone_port_id) then
      raise exception 'Pièce % : elle n''est pas dans votre drone port', v_part.code;
    end if;
    if v_part.status not in ('stock', 'quarantaine') then
      raise exception 'Pièce % : seule une pièce en stock ou en quarantaine peut être transférée', v_part.code;
    end if;
    if v_part.drone_port_id = p_to_port then
      raise exception 'Pièce % : elle est déjà dans ce drone port', v_part.code;
    end if;
    update parts set drone_port_id = p_to_port where id = v_id;
    insert into part_events (part_id, event_type, at, from_port_id, to_port_id, reason)
    values (v_id, 'transfert', mg_now(), v_part.drone_port_id, p_to_port, p_reason);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.transfer_parts(uuid[], uuid, text) from public, anon;
grant execute on function public.transfer_parts(uuid[], uuid, text) to authenticated;

-- Destinations possibles d'un transfert de pièces : un pilote ne voit que son drone port (RLS),
-- il lui faut pourtant la liste des autres drone ports actifs (nom seulement) pour y envoyer des pièces.
create or replace function public.part_transfer_destinations()
returns table (id uuid, name text) language sql stable security definer set search_path = public as $$
  select dp.id, dp.name from drone_ports dp where dp.active order by dp.name
$$;

revoke all on function public.part_transfer_destinations() from public, anon;
grant execute on function public.part_transfer_destinations() to authenticated;
