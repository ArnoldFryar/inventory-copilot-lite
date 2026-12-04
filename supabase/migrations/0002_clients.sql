-- ============================================================================
-- 0002_clients.sql — client (engagement) layer
--
-- Apply after supabase_migration.sql (the baseline). Run in a staging project
-- first. Safe to re-run: every statement is idempotent.
--
-- Adds:
--   clients           one row per client engagement, owned by a user
--   mapping_profiles  saved column mappings per client (or global per user)
--   client_id         on analysis_runs, pfep_parts and the procurement tables
--
-- Existing data is assigned to an "Internal" client per user, then client_id
-- becomes required. All client tables are server-only (service role).
-- ============================================================================

create table if not exists public.clients (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  name        text not null check (char_length(name) between 1 and 120),
  code        text not null check (code ~ '^[A-Z0-9-]{2,16}$'),
  ai_enabled  boolean not null default false,
  thresholds  jsonb not null default '{}'::jsonb,
  settings    jsonb not null default '{}'::jsonb,
  branding    jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  closed_at   timestamptz,
  unique (user_id, code)
);
create index if not exists idx_clients_user on public.clients (user_id, created_at);

create table if not exists public.mapping_profiles (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users(id) on delete cascade,
  client_id         uuid references public.clients(id) on delete cascade,
  module_key        text not null default 'inventory' check (module_key in ('inventory', 'procurement', 'pfep')),
  name              text not null check (char_length(name) between 1 and 80),
  mapping           jsonb not null,
  usage_period_days integer not null default 1 check (usage_period_days between 1 and 3660),
  lead_time_unit    text not null default 'calendar_days'
    check (lead_time_unit in ('calendar_days', 'calendar_weeks', 'unavailable')),
  worksheet         text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists idx_mapping_profiles_user on public.mapping_profiles (user_id, module_key);

-- ── client_id columns ───────────────────────────────────────────────────────
alter table public.analysis_runs add column if not exists client_id uuid references public.clients(id) on delete cascade;
alter table public.pfep_parts add column if not exists client_id uuid references public.clients(id) on delete cascade;
alter table public.procurement_po_lines add column if not exists client_id uuid references public.clients(id) on delete cascade;
alter table public.procurement_supplier_rollups add column if not exists client_id uuid references public.clients(id) on delete cascade;
alter table public.procurement_insights add column if not exists client_id uuid references public.clients(id) on delete cascade;
alter table public.procurement_action_items add column if not exists client_id uuid references public.clients(id) on delete cascade;

-- ── Backfill: one "Internal" client per user with existing data ─────────────
insert into public.clients (user_id, name, code)
select distinct owner, 'Internal', 'INTERNAL'
from (
  select user_id as owner from public.analysis_runs where client_id is null
  union select user_id from public.pfep_parts where client_id is null
) owners
on conflict (user_id, code) do nothing;

update public.analysis_runs r set client_id = c.id
from public.clients c where r.client_id is null and c.user_id = r.user_id and c.code = 'INTERNAL';
update public.pfep_parts p set client_id = c.id
from public.clients c where p.client_id is null and c.user_id = p.user_id and c.code = 'INTERNAL';
update public.procurement_po_lines t set client_id = r.client_id from public.analysis_runs r
where t.client_id is null and t.run_id = r.id;
update public.procurement_supplier_rollups t set client_id = r.client_id from public.analysis_runs r
where t.client_id is null and t.run_id = r.id;
update public.procurement_insights t set client_id = r.client_id from public.analysis_runs r
where t.client_id is null and t.run_id = r.id;
update public.procurement_action_items t set client_id = r.client_id from public.analysis_runs r
where t.client_id is null and t.run_id = r.id;

alter table public.analysis_runs alter column client_id set not null;
alter table public.pfep_parts alter column client_id set not null;
alter table public.procurement_po_lines alter column client_id set not null;
alter table public.procurement_supplier_rollups alter column client_id set not null;
alter table public.procurement_insights alter column client_id set not null;
alter table public.procurement_action_items alter column client_id set not null;

-- ── Indexes: every read is scoped by client ─────────────────────────────────
create index if not exists idx_runs_user_client_module
  on public.analysis_runs (user_id, client_id, module_key, uploaded_at desc);

-- Part numbers are unique per client, not per user: two clients may both
-- have part 1001. The old per-user index let one client overwrite another.
drop index if exists public.idx_pfep_parts_user_part;
create unique index if not exists idx_pfep_parts_client_part
  on public.pfep_parts (user_id, client_id, part_number);

-- ── Server-only access ──────────────────────────────────────────────────────
-- The app reads and writes these through the service role. Signed-in browser
-- clients previously could write procurement and PFEP rows directly with the
-- public key, bypassing the Pro gate and server validation.
alter table public.clients enable row level security;
alter table public.mapping_profiles enable row level security;
revoke all on public.clients from anon, authenticated;
revoke all on public.mapping_profiles from anon, authenticated;
grant select, insert, update, delete on public.clients to service_role;
grant select, insert, update, delete on public.mapping_profiles to service_role;

revoke insert, update, delete on public.procurement_po_lines from anon, authenticated;
revoke insert, update, delete on public.procurement_supplier_rollups from anon, authenticated;
revoke insert, update, delete on public.procurement_insights from anon, authenticated;
revoke insert, update, delete on public.procurement_action_items from anon, authenticated;
revoke insert, update, delete on public.pfep_parts from anon, authenticated;
grant select, insert, update, delete on public.procurement_po_lines to service_role;
grant select, insert, update, delete on public.procurement_supplier_rollups to service_role;
grant select, insert, update, delete on public.procurement_insights to service_role;
grant select, insert, update, delete on public.procurement_action_items to service_role;
grant select, insert, update, delete on public.pfep_parts to service_role;
