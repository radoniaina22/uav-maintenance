-- =====================================================================
-- Vols en cours : heure de largage (réelle une fois passée, sinon estimée), affichée sur les étiquettes du trafic
-- dans WindPath avec l'heure de décollage et l'heure d'atterrissage estimée (demande du 14/12/2026).
-- Remplie par la page Planification (passerelle WindPath) et par l'application GCS (0.6.7+) ;
-- les versions plus anciennes de l'application ne l'envoient pas (colonne vide).
-- =====================================================================
alter table public.live_flights add column if not exists drop_eta timestamptz;
comment on column public.live_flights.drop_eta is 'Heure du largage : réelle si déjà passé, sinon estimée (plan recalé sur le retard mesuré)';
grant select, insert, update, delete on public.live_flights to authenticated;
