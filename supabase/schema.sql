-- FinTrack cloud sync schema. Run once in Supabase: Dashboard -> SQL Editor -> New query -> paste -> Run.
-- Each user has exactly one row holding their vault. The vault is AES-256-GCM ciphertext
-- produced on the user's device; the server never sees plaintext data or the encryption key.

create table if not exists public.vaults (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  vault      jsonb not null,
  version    integer not null default 1 check (version > 0),
  updated_at timestamptz not null default now(),
  -- Only accept the encrypted-envelope shape, and cap size to limit abuse.
  constraint vault_is_envelope check (vault ? 'ct' and vault ? 'iv' and vault ? 'salt' and vault->>'app' = 'fintrack'),
  constraint vault_size check (pg_column_size(vault) < 8 * 1024 * 1024)
);

-- Row Level Security: a signed-in user can only see and change their own row.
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

-- Anonymous (not signed-in) requests get nothing.
revoke all on table public.vaults from anon;
grant select, insert, update, delete on table public.vaults to authenticated;

-- Lets a signed-in user delete their own account (their vault row is removed by the cascade).
create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  delete from auth.users where id = auth.uid();
end;
$$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
