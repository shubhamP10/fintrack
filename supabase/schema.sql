-- FinTrack cloud schema (user ID + 6-digit PIN, email recovery).
-- Safe to re-run: Dashboard -> SQL Editor -> New query -> paste -> Run.
--
-- Data model
--   vaults    one row per user: the finance data, AES-256-GCM encrypted on the device
--             with a random per-user data key. Readable only by its owner (RLS).
--   profiles  user ID, bcrypt PIN hash, lockout counters, and two values encrypted with
--             the Edge Function's ESCROW_KEY (the auth secret and the recovery copy of the
--             data key). No client role can read this table; only the Edge Function can.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------- vaults
create table if not exists public.vaults (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  vault      jsonb not null,
  version    integer not null default 1 check (version > 0),
  updated_at timestamptz not null default now()
);

alter table public.vaults drop constraint if exists vault_is_envelope;
alter table public.vaults drop constraint if exists vault_size;
alter table public.vaults add constraint vault_is_envelope
  check (vault ? 'ct' and vault ? 'iv' and vault->>'app' = 'fintrack');
alter table public.vaults add constraint vault_size
  check (pg_column_size(vault) < 8 * 1024 * 1024);

alter table public.vaults enable row level security;
alter table public.vaults force row level security;

drop policy if exists "vaults_select_own" on public.vaults;
drop policy if exists "vaults_insert_own" on public.vaults;
drop policy if exists "vaults_update_own" on public.vaults;
drop policy if exists "vaults_delete_own" on public.vaults;
create policy "vaults_select_own" on public.vaults
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "vaults_insert_own" on public.vaults
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "vaults_update_own" on public.vaults
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "vaults_delete_own" on public.vaults
  for delete to authenticated using ((select auth.uid()) = user_id);

revoke all on table public.vaults from anon;
grant select, insert, update, delete on table public.vaults to authenticated;

-- ---------------------------------------------------------------- profiles
create table if not exists public.profiles (
  user_id           uuid primary key references auth.users (id) on delete cascade,
  username          text not null unique check (username ~ '^[a-z][a-z0-9_.]{2,19}$'),
  pin_hash          text not null,
  auth_secret_enc   text not null,
  escrow_enc        text not null,
  failed_attempts   integer not null default 0,
  locked_until      timestamptz,
  last_recovery_at  timestamptz,
  recovery_failures integer not null default 0,
  created_at        timestamptz not null default now()
);

-- RLS on with no policies: anon and authenticated users cannot touch this table at all.
alter table public.profiles enable row level security;
alter table public.profiles force row level security;
revoke all on table public.profiles from anon, authenticated;
grant all on table public.profiles to service_role;

-- ---------------------------------------------------------------- functions (Edge Function only)

-- Checks a PIN with per-account lockout: after 5 wrong PINs the account locks for
-- 5 min, then 10, 20, 40 … up to 24 h. Row lock makes parallel guesses count properly.
create or replace function public.fn_check_pin(p_username text, p_pin text)
returns table (status text, user_id uuid, auth_secret_enc text, escrow_enc text, wait_seconds integer)
language plpgsql security definer set search_path = '' as $$
declare
  r public.profiles%rowtype;
  n integer;
begin
  select * into r from public.profiles p where p.username = lower(p_username) for update;
  if not found then
    perform extensions.crypt(p_pin, extensions.gen_salt('bf', 10)); -- same cost as a real check
    return query select 'invalid'::text, null::uuid, null::text, null::text, 0;
    return;
  end if;
  if r.locked_until is not null and r.locked_until > now() then
    return query select 'locked'::text, null::uuid, null::text, null::text,
      ceil(extract(epoch from r.locked_until - now()))::integer;
    return;
  end if;
  if extensions.crypt(p_pin, r.pin_hash) = r.pin_hash then
    update public.profiles p set failed_attempts = 0, locked_until = null where p.user_id = r.user_id;
    return query select 'ok'::text, r.user_id, r.auth_secret_enc, r.escrow_enc, 0;
    return;
  end if;
  n := r.failed_attempts + 1;
  update public.profiles p
     set failed_attempts = n,
         locked_until = case when n >= 5
           then now() + make_interval(mins => least(1440, (5 * power(2, n - 5))::integer))
           else null end
   where p.user_id = r.user_id;
  return query select 'invalid'::text, null::uuid, null::text, null::text, 0;
end;
$$;

create or replace function public.fn_username_taken(p_username text)
returns boolean language sql security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where username = lower(p_username));
$$;

create or replace function public.fn_create_profile(p_user uuid, p_username text, p_pin text, p_auth text, p_escrow text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (user_id, username, pin_hash, auth_secret_enc, escrow_enc)
  values (p_user, lower(p_username), extensions.crypt(p_pin, extensions.gen_salt('bf', 10)), p_auth, p_escrow);
end;
$$;

create or replace function public.fn_set_pin(p_user uuid, p_pin text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.profiles
     set pin_hash = extensions.crypt(p_pin, extensions.gen_salt('bf', 10)),
         failed_attempts = 0, locked_until = null, recovery_failures = 0
   where user_id = p_user;
end;
$$;

create or replace function public.fn_profile_by_user(p_user uuid)
returns table (username text, auth_secret_enc text, escrow_enc text)
language sql security definer set search_path = '' as $$
  select username, auth_secret_enc, escrow_enc from public.profiles where user_id = p_user;
$$;

-- Starts recovery if the user ID and email belong together. Max one email per minute.
create or replace function public.fn_recovery_start(p_username text, p_email text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.profiles%rowtype;
  e text;
begin
  select * into r from public.profiles where username = lower(p_username) for update;
  if not found then return 'nomatch'; end if;
  select lower(email) into e from auth.users where id = r.user_id;
  if e is distinct from lower(trim(p_email)) then return 'nomatch'; end if;
  if r.last_recovery_at is not null and r.last_recovery_at > now() - interval '60 seconds' then return 'wait'; end if;
  update public.profiles set last_recovery_at = now(), recovery_failures = 0 where user_id = r.user_id;
  return 'ok';
end;
$$;

-- Counts wrong recovery codes; after 5 the user must request a new code.
create or replace function public.fn_recovery_fail(p_username text)
returns integer language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update public.profiles set recovery_failures = recovery_failures + 1
   where username = lower(p_username) returning recovery_failures into n;
  return coalesce(n, 0);
end;
$$;

create or replace function public.fn_recovery_failures(p_username text)
returns integer language sql security definer set search_path = '' as $$
  select coalesce((select recovery_failures from public.profiles where username = lower(p_username)), 99);
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'fn_check_pin(text, text)', 'fn_username_taken(text)', 'fn_create_profile(uuid, text, text, text, text)',
    'fn_set_pin(uuid, text)', 'fn_profile_by_user(uuid)', 'fn_recovery_start(text, text)',
    'fn_recovery_fail(text)', 'fn_recovery_failures(text)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- Lets a signed-in user delete their own account (vault and profile go with it).
create or replace function public.delete_my_account()
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  delete from auth.users where id = auth.uid();
end;
$$;
revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- OPTIONAL clean-up, deliberately commented out. Accounts made with the earlier email + password
-- version have no profile and cannot sign in with the user-ID version. After their owners have
-- exported a backup, you can remove them (their encrypted vaults go too) by running:
--   delete from auth.users u where not exists (select 1 from public.profiles p where p.user_id = u.id);
