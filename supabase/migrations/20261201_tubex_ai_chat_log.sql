-- TubeX AI: registro simples de cada pedido ao chat/thumbnail (sucesso ou falha).
-- Independe de tubex_events: serve para o painel Owner mostrar mensagens reais
-- e as falhas que o assinante viu (código do erro), mesmo se o analytics falhar.
create table if not exists public.tubex_ai_chat_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  email text,
  kind text not null default 'chat',          -- chat | thumbnail
  ok boolean not null default true,
  code text,                                  -- código do erro quando ok = false
  mode text,
  action text,
  model text,
  credits integer not null default 0,
  duration_ms integer,
  created_at timestamptz not null default now()
);
create index if not exists tubex_ai_chat_log_user_created_idx on public.tubex_ai_chat_log (user_id, created_at desc);
create index if not exists tubex_ai_chat_log_created_idx on public.tubex_ai_chat_log (created_at desc);
alter table public.tubex_ai_chat_log enable row level security;
-- Sem policies: só o service role (servidor) lê e grava.
