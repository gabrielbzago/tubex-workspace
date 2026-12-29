-- TubeX: campanhas enviadas aos poucos (29/12/2026)
-- Rodar UMA vez no Supabase (SQL Editor), ANTES de subir o site. Pode rodar de novo sem problema.
-- Só cria tabelas novas e libera o registro de envio para quem não tem conta no site.
create table if not exists public.tubex_email_campaigns (
  id uuid primary key default gen_random_uuid(),
  subject text not null,
  content text not null,
  type text not null default 'feedback' check (type in ('feedback','marketing')),
  audience text not null default 'paid' check (audience in ('all','paid','free')),
  min_days integer not null default 0,
  per_day integer not null default 10 check (per_day > 0),
  status text not null default 'active' check (status in ('active','paused','done','canceled')),
  last_run_on date,
  total integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Impede agendar duas vezes a mesma campanha (clique duplo).
create unique index if not exists tubex_email_campaigns_open_uniq
  on public.tubex_email_campaigns (md5(subject || content)) where status in ('active','paused');

-- Uma linha por pessoa em cada campanha: é o que garante que ninguém recebe repetido.
create table if not exists public.tubex_email_campaign_sends (
  campaign_id uuid not null references public.tubex_email_campaigns(id) on delete cascade,
  email text not null,
  status text not null default 'sending',
  provider_id text,
  created_at timestamptz not null default now(),
  primary key (campaign_id, email)
);
alter table public.tubex_email_campaigns enable row level security;
alter table public.tubex_email_campaign_sends enable row level security;
revoke all on public.tubex_email_campaigns from anon, authenticated;
revoke all on public.tubex_email_campaign_sends from anon, authenticated;

-- "Envios recentes": assinante sem conta no site também precisa aparecer.
alter table public.achievement_email_logs alter column user_id drop not null;
