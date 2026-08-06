-- Waitlist table for poolstrade.dev
--
-- Paste into Supabase -> SQL Editor -> New query -> Run. Idempotent; running
-- it twice is harmless.

create table if not exists public.waitlist (
  id         bigint generated always as identity primary key,
  email      text        not null,
  source     text        not null default 'landing',
  created_at timestamptz not null default now()
);

-- Case-insensitive uniqueness. The API lowercases before inserting, but the
-- constraint is what actually makes "Me@x.com" and "me@x.com" one person —
-- and the resulting 23505 is what the endpoint turns into "already on the
-- list" rather than an error.
create unique index if not exists waitlist_email_key
  on public.waitlist (lower(email));

create index if not exists waitlist_created_at_idx
  on public.waitlist (created_at desc);

alter table public.waitlist enable row level security;

-- ---------------------------------------------------------------------------
-- The only policy that exists is INSERT.
--
-- This is the whole security model, so it is worth being explicit about what
-- is deliberately absent: there is no select policy, no update, no delete. RLS
-- denies by default, so the anon role can add a row and can never read one
-- back. Someone who extracts the key from the deployment can sign up strangers
-- for a waitlist; they cannot enumerate who is on it.
--
-- Read your signups from the Supabase dashboard, which uses the service role.
-- ---------------------------------------------------------------------------

drop policy if exists "anon can join waitlist" on public.waitlist;

create policy "anon can join waitlist"
  on public.waitlist
  for insert
  to anon
  with check (
    -- Belt and braces against a malformed insert that bypasses the API.
    email is not null
    and length(email) between 3 and 254
    and position('@' in email) > 1
  );

-- Handy view of signups over time, for when you check whether this worked.
--   select * from public.waitlist_daily;
create or replace view public.waitlist_daily as
  select date_trunc('day', created_at)::date as day, count(*) as signups
  from public.waitlist
  group by 1
  order by 1 desc;
