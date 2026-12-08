-- TubeX: feedback dos usuários (08/12/2026)
-- Rodar UMA vez no Supabase (SQL Editor). Só cria tabela nova; não altera nada existente.
-- Gravação e leitura só pelo servidor (service_role). Navegador (anon/authenticated) não acessa.

create table if not exists public.tubex_feedback (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  kind text not null check (kind in ('uninstall', 'rating')),
  rating smallint check (rating between 1 and 5),
  reasons text[] not null default '{}',
  comment text,
  email text,
  email_verified boolean not null default false,
  plan text,
  version text,
  install_id text,
  page text,
  user_agent text
);

create index if not exists tubex_feedback_created_idx on public.tubex_feedback (created_at desc);
create index if not exists tubex_feedback_install_idx on public.tubex_feedback (install_id, created_at desc);

alter table public.tubex_feedback enable row level security;
revoke all on public.tubex_feedback from anon, authenticated;

-- Conferência: deve listar a tabela com 0 linhas.
select count(*) as linhas from public.tubex_feedback;
