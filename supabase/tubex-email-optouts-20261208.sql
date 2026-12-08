-- TubeX: descadastro de e-mails de pedido de opinião (08/12/2026)
-- Rodar UMA vez no Supabase (SQL Editor). Só cria tabela nova.
create table if not exists public.tubex_email_optouts (
  email text not null,
  kind text not null default 'feedback',
  created_at timestamptz not null default now(),
  primary key (email, kind)
);
alter table public.tubex_email_optouts enable row level security;
revoke all on public.tubex_email_optouts from anon, authenticated;

-- Conferência: quantos usuários receberiam hoje um pedido de opinião
-- (contas do site + e-mails que logaram na extensão, sem repetir).
select count(distinct lower(email)) as destinatarios_hoje from (
  select email from auth.users where email is not null
  union all
  select email from public.tubex_installations where email is not null
) t
where lower(email) not in (select email from public.tubex_email_optouts where kind = 'feedback');
