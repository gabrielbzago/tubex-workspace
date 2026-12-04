import { supabaseAdmin } from "@/lib/supabase-admin";

/**
 * TubeX AI v20 (2026-12-04): créditos diários + saldo mensal criativo + teto de gasto.
 *
 * - Chat: gasta a "energia do dia" (renova 0h de Brasília, não acumula), depois o saldo
 *   do mês e por último os pacotes.
 * - Thumbnail e mensagem com imagem: saldo do mês, depois pacotes.
 * - O saldo do mês renova no dia-âncora da conta (dia do 1º uso, até 28), não no dia 1.
 * - Teto de gasto (US$ por ciclo, ~55% do preço do plano a R$ 6,20/US$): o custo real
 *   de API pago pela franquia é somado; passou do teto, a franquia pausa até renovar.
 *   Garante que nenhum plano custe mais do que paga, mesmo no pior caso.
 *
 * Sem a migração 20261204_tubex_ai_daily_credits.sql o código volta sozinho para o
 * modelo antigo (franquia mensal por mês do calendário).
 */

export const AI_DAILY_CREDITS: Record<string, number> = {
  free: 5, start: 25, member: 40, pro: 60, expert: 110, legend: 220, owner: 5000,
};

export const AI_MONTHLY_CREDITS: Record<string, number> = {
  free: 0, start: 300, member: 500, pro: 1000, expert: 2500, legend: 5000, owner: 100000,
};

/** Teto de custo de API por ciclo (US$). 0 = sem teto. */
export const AI_SPEND_CAP_USD: Record<string, number> = {
  free: 0.25, start: 1.75, member: 1.75, pro: 2.65, expert: 4.4, legend: 8.7, owner: 0,
};

/** Bônus único por conta (créditos de pacote, não expiram): dá para testar 1 thumbnail. */
export const AI_WELCOME_CREDITS = 100;

/** Modelo antigo (só mensal). Usado enquanto a migração v20 não roda. */
export const AI_CREDIT_LIMITS: Record<string, number> = {
  free: 150, start: 600, member: 1000, pro: 2000, expert: 6000, legend: 12000, owner: 100000,
};

export const AI_PLAN_LABELS: Record<string, string> = {
  free: "Free", start: "Start", member: "Membro", pro: "Pro", expert: "Expert", legend: "Legend", owner: "Admin",
};

export const AI_CREDIT_COSTS = {
  chat_fast: 1,
  chat_deep: 3,
  titles: 3,
  description: 1,
  script: 5,
  /** Por imagem anexada no chat (modelo de visão custa ~10x o de texto). */
  image: 12,
  /** Documento de texto anexado (prompt bem maior). */
  document: 2,
  // GPT Image 2.5 em qualidade média, 1536x1024 (~US$ 0,05).
  thumbnail: 100,
} as const;

export type CreditPool = "chat" | "creative";

export function aiPlanKey(plan: string) {
  return plan in AI_DAILY_CREDITS ? plan : "free";
}

export function aiMonthKey() {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Data de hoje em Brasília (YYYY-MM-DD). O Brasil não tem horário de verão desde 2019. */
export function brtToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

function addDaysIso(dayKey: string, days: number) {
  const date = new Date(`${dayKey}T03:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

function addMonthIso(dayKey: string) {
  const [y, m, d] = dayKey.split("-").map(Number);
  return new Date(Date.UTC(y, m, d, 3, 0, 0)).toISOString();
}

export function classifyChatCost(message: string, mode: "fast" | "deep", attachments: { images?: number; documents?: number } = {}) {
  const value = message.toLocaleLowerCase("pt-BR");
  const modeCost = mode === "deep" ? AI_CREDIT_COSTS.chat_deep : AI_CREDIT_COSTS.chat_fast;
  let action = mode === "deep" ? "chat_deep" : "chat_fast";
  let base: number = modeCost;
  if (/\b(t[ií]tulos?|ideias de t[ií]tulos?|headline)\b/.test(value)) { action = "titles"; base = AI_CREDIT_COSTS.titles; }
  else if (/\b(descri[cç][aã]o|description|meta description)\b/.test(value)) { action = "description"; base = AI_CREDIT_COSTS.description; }
  else if (/\b(roteiro|script|narra[cç][aã]o completa)\b/.test(value)) { action = "script"; base = AI_CREDIT_COSTS.script; }
  const images = Math.max(0, Math.min(3, attachments.images || 0));
  const documents = Math.max(0, attachments.documents || 0);
  // Modo profundo nunca sai mais barato por causa de uma palavra-chave.
  const cost = Math.max(base, modeCost) + images * AI_CREDIT_COSTS.image + (documents ? AI_CREDIT_COSTS.document : 0);
  return { action: images ? `${action}+image` : action, cost, pool: (images ? "creative" : "chat") as CreditPool };
}

/** Preço público por milhão de tokens (US$): [entrada, saída]. Revisar quando o provedor mudar. */
const MODEL_PRICES: Record<string, [number, number]> = {
  "openai/gpt-oss-20b": [0.17, 0.36],
  "openai/gpt-oss-120b": [0.33, 0.71],
  "qwen/qwen3.8-27b": [0.8, 4.0],
  "meta-llama/llama-4-scout-17b-16e-instruct": [0.11, 0.34],
  "meta-llama/llama-4-maverick-17b-128e-instruct": [0.2, 0.6],
  "gpt-4.1-mini": [0.4, 1.6],
  "gpt-4.1-nano": [0.1, 0.4],
  "gpt-4o-mini": [0.15, 0.6],
};
/** Modelo desconhecido: preço alto de propósito, para nunca subestimar o custo. */
const UNKNOWN_MODEL_PRICE: [number, number] = [1.0, 4.0];

function modelPrices(): Record<string, [number, number]> {
  try {
    const extra = process.env.AI_MODEL_PRICES ? JSON.parse(process.env.AI_MODEL_PRICES) : null;
    return extra && typeof extra === "object" ? { ...MODEL_PRICES, ...extra } : MODEL_PRICES;
  } catch {
    return MODEL_PRICES;
  }
}

export function estimateChatCostUsd(model: string, promptTokens: number, completionTokens: number) {
  const [input, output] = modelPrices()[model] || UNKNOWN_MODEL_PRICE;
  return (Math.max(0, promptTokens) * input + Math.max(0, completionTokens) * output) / 1_000_000;
}

/** gpt-image-2.5-flare média 1536x1024, com folga; referências adicionam tokens de imagem. */
export function estimateThumbnailCostUsd(references: number) {
  return 0.06 + 0.01 * Math.max(0, references);
}

/** Função/tabela nova ainda não criada no banco (migração não rodada). */
function isMissingObject(error: any) {
  const text = `${error?.code || ""} ${error?.message || ""}`;
  return /PGRST202|PGRST205|42883|42P01|does not exist|Could not find/i.test(text);
}

export type AIQuotaBucket = { used: number; limit: number; remaining: number; resetsAt: string };

export type AIQuotaPayload = {
  plan: string;
  planLabel: string;
  /** "daily" = modelo v20; "monthly" = modelo antigo (migração não rodada). */
  model: "daily" | "monthly";
  /** Saldo do mês usado / franquia do mês (thumbnails, imagens e excesso do chat). */
  used: number;
  limit: number;
  planRemaining: number;
  packBalance: number;
  /** Total disponível agora para o chat (dia + mês + pacotes). */
  remaining: number;
  daily?: AIQuotaBucket;
  monthly?: AIQuotaBucket;
  /** Franquia pausada pelo teto de uso justo até a renovação do ciclo. */
  fairUseBlocked?: boolean;
  cost?: number;
  action?: string;
};

type StateRow = { dayUsed: number; monthUsed: number; packBalance: number; spend: number; dayKey: string; cycleStart: string };

function buildDailyQuota(plan: string, row: StateRow, extra: { cost?: number; action?: string } = {}): AIQuotaPayload {
  const key = aiPlanKey(plan);
  const dailyLimit = AI_DAILY_CREDITS[key];
  const monthlyLimit = AI_MONTHLY_CREDITS[key];
  const cap = AI_SPEND_CAP_USD[key] || 0;
  const blocked = cap > 0 && row.spend >= cap;
  const dayRemaining = blocked ? 0 : Math.max(0, dailyLimit - row.dayUsed);
  const monthRemaining = blocked ? 0 : Math.max(0, monthlyLimit - row.monthUsed);
  const cycleEnds = addMonthIso(row.cycleStart);
  return {
    plan: key, planLabel: AI_PLAN_LABELS[key] || key, model: "daily",
    used: row.monthUsed, limit: monthlyLimit, planRemaining: monthRemaining, packBalance: row.packBalance,
    remaining: dayRemaining + monthRemaining + row.packBalance,
    daily: { used: row.dayUsed, limit: dailyLimit, remaining: dayRemaining, resetsAt: addDaysIso(row.dayKey, 1) },
    monthly: { used: row.monthUsed, limit: monthlyLimit, remaining: monthRemaining, resetsAt: cycleEnds },
    fairUseBlocked: blocked,
    ...extra,
  };
}

/** Quota no formato antigo (só mensal). */
export function buildQuota(plan: string, used: number, packBalance: number, extra: { cost?: number; action?: string } = {}): AIQuotaPayload {
  const key = plan in AI_CREDIT_LIMITS ? plan : "free";
  const limit = AI_CREDIT_LIMITS[key];
  const planRemaining = Math.max(0, limit - used);
  return {
    plan: key, planLabel: AI_PLAN_LABELS[key] || key, model: "monthly", used, limit,
    planRemaining, packBalance, remaining: planRemaining + packBalance, ...extra,
  };
}

async function readLegacyState(userId: string) {
  const [usage, wallet] = await Promise.all([
    supabaseAdmin.from("tubex_ai_credit_usage").select("used").eq("user_id", userId).eq("month_key", aiMonthKey()).maybeSingle(),
    supabaseAdmin.from("tubex_ai_credit_wallet").select("balance").eq("user_id", userId).maybeSingle(),
  ]);
  if (usage.error) throw new Error(`Não foi possível consultar os créditos da IA: ${usage.error.message}`);
  if (wallet.error && !isMissingObject(wallet.error)) throw new Error(`Não foi possível consultar o saldo de pacotes: ${wallet.error.message}`);
  return { used: Number(usage.data?.used || 0), packBalance: Number(wallet.data?.balance || 0) };
}

/** Saldo atual da conta, sem consumir nada. */
export async function readCreditState(userId: string, plan: string): Promise<AIQuotaPayload> {
  const state = await supabaseAdmin.rpc("tubex_ai_credit_state_v3", { p_user_id: userId, p_today: brtToday(), p_welcome: AI_WELCOME_CREDITS });
  if (!state.error) {
    const row: any = Array.isArray(state.data) ? state.data[0] : state.data;
    return buildDailyQuota(plan, {
      dayUsed: Number(row?.day_used || 0), monthUsed: Number(row?.month_used || 0), packBalance: Number(row?.pack_balance || 0),
      spend: Number(row?.spend_usd || 0), dayKey: String(row?.day_key || brtToday()), cycleStart: String(row?.cycle_start || brtToday()),
    });
  }
  if (!isMissingObject(state.error)) throw new Error(`Não foi possível consultar os créditos da IA: ${state.error.message}`);
  const legacy = await readLegacyState(userId);
  return buildQuota(plan, legacy.used, legacy.packBalance);
}

export type CreditReservation = {
  allowed: boolean;
  version: 2 | 3;
  plan: string;
  pool: CreditPool;
  cost: number;
  fromDay: number;
  fromMonth: number;
  fromPack: number;
  dayKey: string;
  /** v3: chave do ciclo ("c2026-12-04"); v2: mês do calendário. */
  cycleKey: string;
  planBlocked: boolean;
  /** Saldo depois desta reserva. */
  quota: AIQuotaPayload;
  /** Saldo se a reserva for devolvida. */
  quotaIfReleased: AIQuotaPayload;
};

/** Reserva créditos antes de chamar a IA. */
export async function reserveCredits(userId: string, plan: string, cost: number, pool: CreditPool, extra: { action?: string } = {}): Promise<CreditReservation> {
  const key = aiPlanKey(plan);
  const today = brtToday();
  const v3 = await supabaseAdmin.rpc("consume_tubex_ai_credits_v3", {
    p_user_id: userId, p_today: today, p_pool: pool, p_cost: cost,
    p_daily_limit: AI_DAILY_CREDITS[key], p_monthly_limit: AI_MONTHLY_CREDITS[key],
    p_spend_cap: AI_SPEND_CAP_USD[key] || 0, p_welcome: AI_WELCOME_CREDITS,
  });
  if (!v3.error) {
    const row: any = Array.isArray(v3.data) ? v3.data[0] : v3.data;
    const fromDay = Number(row?.from_day || 0), fromMonth = Number(row?.from_month || 0), fromPack = Number(row?.from_pack || 0);
    const after: StateRow = {
      dayUsed: Number(row?.day_used || 0), monthUsed: Number(row?.month_used || 0), packBalance: Number(row?.pack_balance || 0),
      spend: Number(row?.spend_usd || 0), dayKey: String(row?.day_key || today), cycleStart: String(row?.cycle_start || today),
    };
    const released: StateRow = { ...after, dayUsed: Math.max(0, after.dayUsed - fromDay), monthUsed: Math.max(0, after.monthUsed - fromMonth), packBalance: after.packBalance + fromPack };
    return {
      allowed: Boolean(row?.allowed), version: 3, plan: key, pool, cost, fromDay, fromMonth, fromPack,
      dayKey: after.dayKey, cycleKey: String(row?.cycle_key || ""), planBlocked: Boolean(row?.plan_blocked),
      quota: buildDailyQuota(key, after, { cost, ...extra }),
      quotaIfReleased: buildDailyQuota(key, released),
    };
  }
  if (!isMissingObject(v3.error)) throw new Error(`Falha no controle de créditos: ${v3.error.message}`);

  // Compatibilidade: migração v20 ainda não rodou → franquia mensal antiga + pacotes.
  const monthKey = aiMonthKey();
  const limit = AI_CREDIT_LIMITS[key in AI_CREDIT_LIMITS ? key : "free"];
  const v2 = await supabaseAdmin.rpc("consume_tubex_ai_credits_v2", { p_user_id: userId, p_month_key: monthKey, p_monthly_limit: limit, p_cost: cost });
  let allowed: boolean, used: number, fromPlan: number, fromPack: number, packBalance: number;
  if (!v2.error) {
    const row: any = Array.isArray(v2.data) ? v2.data[0] : v2.data;
    allowed = Boolean(row?.allowed); used = Number(row?.used || 0); fromPlan = Number(row?.from_plan || 0);
    fromPack = Number(row?.from_pack || 0); packBalance = Number(row?.pack_balance || 0);
  } else {
    if (!isMissingObject(v2.error)) throw new Error(`Falha no controle de créditos: ${v2.error.message}`);
    const v1 = await supabaseAdmin.rpc("consume_tubex_ai_credits", { p_user_id: userId, p_month_key: monthKey, p_monthly_limit: limit, p_cost: cost });
    if (v1.error) throw new Error(`Falha no controle de créditos: ${v1.error.message}`);
    const row: any = Array.isArray(v1.data) ? v1.data[0] : v1.data;
    allowed = Boolean(row?.allowed); used = Number(row?.used || 0); fromPlan = allowed ? cost : 0; fromPack = 0; packBalance = 0;
  }
  return {
    allowed, version: 2, plan: key, pool, cost, fromDay: 0, fromMonth: fromPlan, fromPack, dayKey: today, cycleKey: monthKey, planBlocked: false,
    quota: buildQuota(key, used, packBalance, { cost, ...extra }),
    quotaIfReleased: buildQuota(key, Math.max(0, used - fromPlan), packBalance + fromPack),
  };
}

/** Devolve exatamente o que a reserva tirou de cada lado. */
export async function releaseCredits(userId: string, reservation: CreditReservation | null | undefined) {
  if (!reservation?.allowed || reservation.fromDay + reservation.fromMonth + reservation.fromPack <= 0) return;
  if (reservation.version === 3) {
    const result = await supabaseAdmin.rpc("release_tubex_ai_credits_v3", {
      p_user_id: userId, p_day_key: reservation.dayKey, p_cycle_key: reservation.cycleKey,
      p_from_day: reservation.fromDay, p_from_month: reservation.fromMonth, p_from_pack: reservation.fromPack,
    });
    if (result.error) throw new Error(`Falha ao devolver créditos: ${result.error.message}`);
    return;
  }
  if (reservation.fromPack > 0) {
    const result = await supabaseAdmin.rpc("release_tubex_ai_credits_v2", {
      p_user_id: userId, p_month_key: reservation.cycleKey, p_from_plan: reservation.fromMonth, p_from_pack: reservation.fromPack,
    });
    if (result.error) throw new Error(`Falha ao devolver créditos: ${result.error.message}`);
    return;
  }
  const result = await supabaseAdmin.rpc("release_tubex_ai_credits", { p_user_id: userId, p_month_key: reservation.cycleKey, p_cost: reservation.fromMonth });
  if (result.error) throw new Error(`Falha ao devolver créditos: ${result.error.message}`);
}

/**
 * Soma o custo real de API. Só a parte paga pela franquia do plano conta para o teto
 * (o que saiu de pacotes já foi pago à parte). Nunca derruba a resposta.
 */
export async function recordAISpend(userId: string, reservation: CreditReservation | null | undefined, usd: number) {
  if (!reservation || reservation.version !== 3 || !reservation.cycleKey || !(usd > 0)) return;
  const total = reservation.fromDay + reservation.fromMonth + reservation.fromPack;
  const planShare = total > 0 ? (reservation.fromDay + reservation.fromMonth) / total : 0;
  try {
    const { error } = await supabaseAdmin.rpc("add_tubex_ai_spend", {
      p_user_id: userId, p_cycle_key: reservation.cycleKey,
      p_plan_usd: Number((usd * planShare).toFixed(6)), p_total_usd: Number(usd.toFixed(6)),
    });
    if (error) console.warn("[TubeX AI spend]", error.message);
  } catch (error: any) {
    console.warn("[TubeX AI spend]", error?.message || error);
  }
}

/** Mensagem quando não há saldo para a ação pedida. */
export function creditsExhaustedMessage(quota: AIQuotaPayload, cost: number, pool: CreditPool, what = "Esta solicitação") {
  const plural = cost === 1 ? "crédito" : "créditos";
  if (quota.model !== "daily") {
    return `Seus créditos acabaram. ${what} custa ${cost} ${plural} e você tem ${quota.remaining} disponíveis. Compre um pacote de créditos ou faça upgrade para continuar usando o TubeX AI.`;
  }
  const date = (iso?: string) => iso ? new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit" }) : "";
  if (quota.fairUseBlocked) {
    return `Você chegou ao limite de uso justo do plano ${quota.planLabel} neste ciclo. A franquia volta em ${date(quota.monthly?.resetsAt)}. Créditos de pacote continuam funcionando.`;
  }
  if (pool === "creative") {
    const available = quota.planRemaining + quota.packBalance;
    return `${what} usa o saldo do mês: custa ${cost} ${plural} e você tem ${available}. O saldo do mês renova em ${date(quota.monthly?.resetsAt)}. Compre um pacote ou faça upgrade para continuar agora.`;
  }
  return `Seus créditos de hoje acabaram. ${what} custa ${cost} ${plural}. Eles renovam à meia-noite (horário de Brasília); para continuar agora, compre um pacote ou faça upgrade.`;
}
