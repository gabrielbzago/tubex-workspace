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

-- Aceite de "dicas e novidades" sincronizado entre site e extensão (por e-mail).
create table if not exists public.tubex_marketing_consent (
  email text primary key,
  marketing_enabled boolean not null default false,
  source text,
  updated_at timestamptz not null default now()
);
alter table public.tubex_marketing_consent enable row level security;
revoke all on public.tubex_marketing_consent from anon, authenticated;

-- Copia os aceites que já existem no site (Conquistas > Notificações).
insert into public.tubex_marketing_consent (email, marketing_enabled, source, updated_at)
select lower(u.email), true, 'site_settings', coalesce(p.updated_at, now())
from public.achievement_preferences p join auth.users u on u.id = p.user_id
where p.marketing_enabled = true and u.email is not null
on conflict (email) do nothing;
