-- TubeX 4.4.61: pacote agência (em teste, só Owner).
-- Rode uma vez no SQL Editor do Supabase. Não mexe em nenhuma tabela existente.

-- 1) Equipe: e-mails extras ligados à conta do dono (agência).
--    O planoSB do backend dá ao membro o plano do dono (nível expert) quando ele não tem plano pago próprio.
create table if not exists public.tubex_agency_members (
  id uuid primary key default gen_random_uuid(),
  owner_email text not null,
  member_email text not null,
  role text not null default 'editor' check (role in ('editor','viewer')),
  status text not null default 'active' check (status in ('active','removed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_seen_at timestamptz,
  unique (owner_email, member_email)
);
create index if not exists tubex_agency_members_member_idx on public.tubex_agency_members (member_email, status);
alter table public.tubex_agency_members enable row level security;
-- Sem políticas: só o service role (backend e site) lê e grava.

-- 2) Relatórios do cliente publicados por link (tubexai.com.br/relatorio/<id>).
create table if not exists public.tubex_client_reports (
  id text primary key,
  owner_email text not null,
  channel_id text not null,
  channel_title text,
  days int not null default 28,
  payload jsonb not null,
  views int not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '90 days')
);
create index if not exists tubex_client_reports_owner_idx on public.tubex_client_reports (owner_email, created_at desc);
alter table public.tubex_client_reports enable row level security;

-- Contador de visualizações do link (chamado pela página do relatório).
create or replace function public.tubex_client_report_seen(p_id text)
returns void language sql security definer set search_path = public as $$
  update public.tubex_client_reports set views = views + 1 where id = p_id;
$$;
revoke all on function public.tubex_client_report_seen(text) from public, anon, authenticated;
grant execute on function public.tubex_client_report_seen(text) to service_role;
