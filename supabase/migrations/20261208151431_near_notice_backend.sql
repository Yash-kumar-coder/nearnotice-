begin;

create schema if not exists extensions;
create extension if not exists postgis with schema extensions;

-- Respect the schema of an already-installed PostGIS extension.
do $$
declare spatial_schema name;
begin
  select n.nspname into strict spatial_schema
  from pg_extension e join pg_namespace n on n.oid = e.extnamespace
  where e.extname = 'postgis';

  execute format($ddl$
    alter table public.notices add column if not exists geo %1$I.geography(Point, 4326)
    generated always as (
      case when latitude between -90 and 90 and longitude between -180 and 180
        then %1$I.st_setsrid(%1$I.st_makepoint(longitude, latitude), 4326)::%1$I.geography
      end
    ) stored
  $ddl$, spatial_schema);
end $$;

create index if not exists idx_notices_published_geo
  on public.notices using gist (geo) where status = 'published';
create index if not exists idx_notices_active_area_feed
  on public.notices (lower(area_label), created_at desc, id desc) where status = 'published';
create index if not exists idx_notices_owner_feed
  on public.notices (owner_id, created_at desc, id desc);

-- Keep historical rows readable. These constraints apply to new writes and updates.
do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.notices'::regclass and conname = 'near_notice_input_check') then
    alter table public.notices add constraint near_notice_input_check check (
      char_length(category) between 1 and 120 and char_length(area_label) between 1 and 160
      and char_length(contact_number) <= 32 and contact_type in ('call', 'whatsapp', 'both')
    ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.notice_reports'::regclass and conname = 'near_notice_report_input_check') then
    alter table public.notice_reports add constraint near_notice_report_input_check check (
      char_length(reason) between 1 and 180 and char_length(details) <= 5000
      and status in ('pending', 'in_progress', 'resolved', 'dismissed')
    ) not valid;
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'public.support_tickets'::regclass and conname = 'near_notice_ticket_input_check') then
    alter table public.support_tickets add constraint near_notice_ticket_input_check check (
      char_length(message) <= 5000 and char_length(name) <= 120 and char_length(email) <= 254
      and char_length(phone) <= 32 and char_length(subject) <= 200
      and char_length(target_id) <= 160 and char_length(reason) <= 180
    ) not valid;
  end if;
end $$;

-- Restrictive so the author's permissive ALL policy cannot bypass insert attribution.
drop policy if exists "Report submission identity" on public.notice_reports;
create policy "Report submission identity" on public.notice_reports as restrictive
  for insert to anon, authenticated
  with check (reporter_id is not distinct from (select auth.uid()) and status = 'pending');

drop policy if exists "Ticket submission identity" on public.support_tickets;
create policy "Ticket submission identity" on public.support_tickets as restrictive
  for insert to anon, authenticated
  with check (user_id is not distinct from (select auth.uid()) and status = 'pending' and admin_notes is null);

-- Idempotency marker for Redis view batches. One outstanding batch per Redis namespace.
create schema if not exists nn_private;
revoke all on schema nn_private from public, anon, authenticated;
create table if not exists nn_private.view_flush (
  singleton boolean primary key check (singleton),
  batch uuid not null
);
alter table nn_private.view_flush enable row level security;

-- The legacy RPC remains available for the existing frontend and the Redis-free API.
create or replace function public.increment_notice_views(notice_id uuid)
returns void language sql security definer set search_path = ''
as $$
  update public.notices
    set views_count = least(coalesce(views_count, 0)::bigint + 1, 2147483647)::integer
  where id = notice_id and status = 'published' and expires_at > pg_catalog.now()
$$;

commit;
