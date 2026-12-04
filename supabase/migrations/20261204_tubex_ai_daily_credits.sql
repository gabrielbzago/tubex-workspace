-- TubeX AI v20 (2026-12-04): créditos diários + saldo mensal criativo + teto de gasto.
--
-- Como funciona:
--   * Chat (rápido, profundo, títulos, descrição, roteiro) gasta primeiro a "energia do dia"
--     (renova à meia-noite de Brasília, não acumula), depois o saldo do mês, depois pacotes.
--   * Thumbnail e mensagem com imagem gastam só o saldo do mês e depois pacotes.
--   * O saldo do mês renova no "aniversário" da conta no TubeX AI (dia do primeiro uso
--     depois desta migração, limitado ao dia 28), e não mais no dia 1 para todo mundo.
--   * Teto de gasto: o servidor soma o custo real de API (US$) pago pelo plano no ciclo.
--     Passou do teto do plano, a franquia do plano fica pausada até renovar (pacotes
--     continuam funcionando). Isso garante que nenhum plano custe mais do que paga.
--   * Bônus de boas-vindas: créditos de pacote (não expiram) dados uma única vez por conta.
--
-- Depende de 20261126_tubex_shared_ai_credits.sql e 20261126_tubex_ai_credit_packs.sql.
-- Rode no Supabase > SQL Editor ANTES ou DEPOIS do deploy: sem esta migração o site
-- continua no modelo antigo (franquia mensal), sem erro.

create table if not exists public.tubex_ai_credit_cycle (
  user_id uuid primary key,
  anchor_day integer not null check (anchor_day between 1 and 28),
  welcome_granted integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.tubex_ai_daily_usage (
  user_id uuid not null,
  day_key text not null,
  used integer not null default 0 check (used >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, day_key)
);
create index if not exists tubex_ai_daily_usage_day_idx on public.tubex_ai_daily_usage(day_key);

create table if not exists public.tubex_ai_spend (
  user_id uuid not null,
  cycle_key text not null,
  usd numeric(12, 6) not null default 0,
  usd_total numeric(12, 6) not null default 0,
  requests integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, cycle_key)
);

alter table public.tubex_ai_credit_cycle enable row level security;
alter table public.tubex_ai_daily_usage enable row level security;
alter table public.tubex_ai_spend enable row level security;
revoke all on public.tubex_ai_credit_cycle from anon, authenticated;
revoke all on public.tubex_ai_daily_usage from anon, authenticated;
revoke all on public.tubex_ai_spend from anon, authenticated;
grant all on public.tubex_ai_credit_cycle to service_role;
grant all on public.tubex_ai_daily_usage to service_role;
grant all on public.tubex_ai_spend to service_role;

-- Custo real por pedido no log (tokens e US$).
alter table if exists public.tubex_ai_chat_log add column if not exists prompt_tokens integer;
alter table if exists public.tubex_ai_chat_log add column if not exists completion_tokens integer;
alter table if exists public.tubex_ai_chat_log add column if not exists cost_usd numeric(12, 6);

-- Início do ciclo mensal que contém p_today, para um dia-âncora (1..28).
create or replace function public.tubex_ai_cycle_start(p_today date, p_anchor integer)
returns date
language sql
immutable
as $$
  select case
    when extract(day from p_today)::int >= p_anchor
      then make_date(extract(year from p_today)::int, extract(month from p_today)::int, p_anchor)
    else (make_date(extract(year from p_today)::int, extract(month from p_today)::int, p_anchor) - interval '1 month')::date
  end;
$$;

-- Garante a linha de ciclo da conta e dá o bônus de boas-vindas uma única vez.
create or replace function public.tubex_ai_ensure_cycle(p_user_id uuid, p_today date, p_welcome integer)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_anchor integer;
  v_inserted boolean := false;
begin
  insert into public.tubex_ai_credit_cycle(user_id, anchor_day, welcome_granted)
  values (p_user_id, least(extract(day from p_today)::int, 28), greatest(coalesce(p_welcome, 0), 0))
  on conflict (user_id) do nothing
  returning anchor_day into v_anchor;
  v_inserted := v_anchor is not null;

  if v_inserted and coalesce(p_welcome, 0) > 0 then
    insert into public.tubex_ai_credit_wallet as w (user_id, balance)
    values (p_user_id, p_welcome)
    on conflict (user_id) do update set balance = w.balance + excluded.balance, updated_at = now();
  end if;

  if v_anchor is null then
    select c.anchor_day into v_anchor from public.tubex_ai_credit_cycle c where c.user_id = p_user_id;
  end if;
  return v_anchor;
end;
$$;

-- Estado atual (sem consumir): uso do dia, do ciclo, pacotes e gasto.
create or replace function public.tubex_ai_credit_state_v3(p_user_id uuid, p_today date, p_welcome integer)
returns table(anchor_day integer, cycle_start date, day_key text, cycle_key text, day_used integer, month_used integer, pack_balance integer, spend_usd numeric)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_anchor integer;
  v_start date;
  v_day_key text := to_char(p_today, 'YYYY-MM-DD');
  v_cycle_key text;
begin
  v_anchor := public.tubex_ai_ensure_cycle(p_user_id, p_today, p_welcome);
  v_start := public.tubex_ai_cycle_start(p_today, v_anchor);
  v_cycle_key := 'c' || to_char(v_start, 'YYYY-MM-DD');
  return query select
    v_anchor, v_start, v_day_key, v_cycle_key,
    coalesce((select d.used from public.tubex_ai_daily_usage d where d.user_id = p_user_id and d.day_key = v_day_key), 0),
    coalesce((select u.used from public.tubex_ai_credit_usage u where u.user_id = p_user_id and u.month_key = v_cycle_key), 0),
    coalesce((select w.balance from public.tubex_ai_credit_wallet w where w.user_id = p_user_id), 0),
    coalesce((select s.usd from public.tubex_ai_spend s where s.user_id = p_user_id and s.cycle_key = v_cycle_key), 0)::numeric;
end;
$$;

-- Consome créditos. p_pool = 'chat' (dia -> mês -> pacote) ou 'creative' (mês -> pacote).
-- p_spend_cap > 0 e gasto do ciclo >= teto: franquia do plano pausada, só pacotes.
create or replace function public.consume_tubex_ai_credits_v3(
  p_user_id uuid,
  p_today date,
  p_pool text,
  p_cost integer,
  p_daily_limit integer,
  p_monthly_limit integer,
  p_spend_cap numeric,
  p_welcome integer
)
returns table(
  allowed boolean, from_day integer, from_month integer, from_pack integer,
  day_used integer, month_used integer, pack_balance integer, spend_usd numeric,
  plan_blocked boolean, day_key text, cycle_key text, cycle_start date
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_cost integer := greatest(coalesce(p_cost, 0), 0);
  v_anchor integer;
  v_start date;
  v_day_key text := to_char(p_today, 'YYYY-MM-DD');
  v_cycle_key text;
  v_day integer;
  v_month integer;
  v_balance integer;
  v_spend numeric;
  v_blocked boolean;
  v_from_day integer := 0;
  v_from_month integer := 0;
  v_from_pack integer := 0;
  v_left integer;
begin
  v_anchor := public.tubex_ai_ensure_cycle(p_user_id, p_today, p_welcome);
  v_start := public.tubex_ai_cycle_start(p_today, v_anchor);
  v_cycle_key := 'c' || to_char(v_start, 'YYYY-MM-DD');

  insert into public.tubex_ai_daily_usage(user_id, day_key, used) values (p_user_id, v_day_key, 0)
  on conflict (user_id, day_key) do nothing;
  insert into public.tubex_ai_credit_usage(user_id, month_key, used) values (p_user_id, v_cycle_key, 0)
  on conflict (user_id, month_key) do nothing;
  insert into public.tubex_ai_credit_wallet(user_id) values (p_user_id)
  on conflict (user_id) do nothing;

  -- Trava sempre na mesma ordem: dia, mês, carteira.
  select d.used into v_day from public.tubex_ai_daily_usage d
   where d.user_id = p_user_id and d.day_key = v_day_key for update;
  select u.used into v_month from public.tubex_ai_credit_usage u
   where u.user_id = p_user_id and u.month_key = v_cycle_key for update;
  select w.balance into v_balance from public.tubex_ai_credit_wallet w
   where w.user_id = p_user_id for update;
  select s.usd into v_spend from public.tubex_ai_spend s
   where s.user_id = p_user_id and s.cycle_key = v_cycle_key;
  v_day := coalesce(v_day, 0);
  v_month := coalesce(v_month, 0);
  v_balance := coalesce(v_balance, 0);
  v_spend := coalesce(v_spend, 0);
  v_blocked := coalesce(p_spend_cap, 0) > 0 and v_spend >= p_spend_cap;

  v_left := v_cost;
  if not v_blocked and p_pool = 'chat' then
    v_from_day := least(v_left, greatest(coalesce(p_daily_limit, 0) - v_day, 0));
    v_left := v_left - v_from_day;
  end if;
  if not v_blocked then
    v_from_month := least(v_left, greatest(coalesce(p_monthly_limit, 0) - v_month, 0));
    v_left := v_left - v_from_month;
  end if;
  v_from_pack := v_left;

  if v_cost = 0 or v_from_pack > v_balance then
    return query select (v_cost = 0), 0, 0, 0, v_day, v_month, v_balance, v_spend, v_blocked, v_day_key, v_cycle_key, v_start;
    return;
  end if;

  if v_from_day > 0 then
    update public.tubex_ai_daily_usage d set used = d.used + v_from_day, updated_at = now()
     where d.user_id = p_user_id and d.day_key = v_day_key;
    v_day := v_day + v_from_day;
  end if;
  if v_from_month > 0 then
    update public.tubex_ai_credit_usage u set used = u.used + v_from_month, updated_at = now()
     where u.user_id = p_user_id and u.month_key = v_cycle_key;
    v_month := v_month + v_from_month;
  end if;
  if v_from_pack > 0 then
    update public.tubex_ai_credit_wallet w set balance = w.balance - v_from_pack, updated_at = now()
     where w.user_id = p_user_id;
    v_balance := v_balance - v_from_pack;
  end if;

  return query select true, v_from_day, v_from_month, v_from_pack, v_day, v_month, v_balance, v_spend, v_blocked, v_day_key, v_cycle_key, v_start;
end;
$$;

-- Devolve exatamente o que a reserva tirou (falha da IA antes de responder).
create or replace function public.release_tubex_ai_credits_v3(
  p_user_id uuid, p_day_key text, p_cycle_key text,
  p_from_day integer, p_from_month integer, p_from_pack integer
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(p_from_day, 0) > 0 then
    update public.tubex_ai_daily_usage d set used = greatest(d.used - p_from_day, 0), updated_at = now()
     where d.user_id = p_user_id and d.day_key = p_day_key;
  end if;
  if coalesce(p_from_month, 0) > 0 then
    update public.tubex_ai_credit_usage u set used = greatest(u.used - p_from_month, 0), updated_at = now()
     where u.user_id = p_user_id and u.month_key = p_cycle_key;
  end if;
  if coalesce(p_from_pack, 0) > 0 then
    insert into public.tubex_ai_credit_wallet as w (user_id, balance) values (p_user_id, p_from_pack)
    on conflict (user_id) do update set balance = w.balance + excluded.balance, updated_at = now();
  end if;
end;
$$;

-- Soma o custo real de API do pedido. p_plan_usd = parte paga pela franquia do plano.
create or replace function public.add_tubex_ai_spend(p_user_id uuid, p_cycle_key text, p_plan_usd numeric, p_total_usd numeric)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_usd numeric;
begin
  insert into public.tubex_ai_spend as s (user_id, cycle_key, usd, usd_total, requests)
  values (p_user_id, p_cycle_key, greatest(coalesce(p_plan_usd, 0), 0), greatest(coalesce(p_total_usd, 0), 0), 1)
  on conflict (user_id, cycle_key) do update
     set usd = s.usd + excluded.usd,
         usd_total = s.usd_total + excluded.usd_total,
         requests = s.requests + 1,
         updated_at = now()
  returning s.usd into v_usd;
  return v_usd;
end;
$$;

revoke all on function public.tubex_ai_ensure_cycle(uuid, date, integer) from public, anon, authenticated;
revoke all on function public.tubex_ai_credit_state_v3(uuid, date, integer) from public, anon, authenticated;
revoke all on function public.consume_tubex_ai_credits_v3(uuid, date, text, integer, integer, integer, numeric, integer) from public, anon, authenticated;
revoke all on function public.release_tubex_ai_credits_v3(uuid, text, text, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.add_tubex_ai_spend(uuid, text, numeric, numeric) from public, anon, authenticated;
grant execute on function public.tubex_ai_ensure_cycle(uuid, date, integer) to service_role;
grant execute on function public.tubex_ai_credit_state_v3(uuid, date, integer) to service_role;
grant execute on function public.consume_tubex_ai_credits_v3(uuid, date, text, integer, integer, integer, numeric, integer) to service_role;
grant execute on function public.release_tubex_ai_credits_v3(uuid, text, text, integer, integer, integer) to service_role;
grant execute on function public.add_tubex_ai_spend(uuid, text, numeric, numeric) to service_role;
