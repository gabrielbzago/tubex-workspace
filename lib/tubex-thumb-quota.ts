import { supabaseAdmin } from "@/lib/supabase-admin";

/**
 * Cota de thumbnails do TubeX AI do site (2026-12-13).
 *
 * - Conta na MESMA tabela da extensão (tubex_usage_daily, feature "image", por e-mail
 *   do plano, dia de São Paulo). Site + extensão somam juntos.
 * - Dentro da cota do plano a thumbnail não gasta créditos do chat.
 * - Passou da cota, cai nos créditos (saldo do mês e pacotes), como antes.
 * - Teto anti-abuso de 50 por dia por e-mail vale sempre (Owner fora).
 * - Erro de contagem libera (fail-open).
 *
 * Mudar limites sem mexer no código: env TUBEX_THUMB_LIMITS_JSON, ex.:
 *   {"daily":{"start":3},"monthly":{"start":20}}   (monthly 0 = sem teto no mês)
 */
const DEFAULT_DAILY: Record<string, number> = { free: 2, start: 3, member: 10, pro: 20, expert: 50, legend: 50 };
const DEFAULT_MONTHLY: Record<string, number> = { free: 2, start: 20, member: 30, pro: 30, expert: 50, legend: 50 };

function limitsFromEnv() {
  try {
    const raw = JSON.parse(process.env.TUBEX_THUMB_LIMITS_JSON || "{}");
    return { daily: { ...DEFAULT_DAILY, ...(raw?.daily || {}) }, monthly: { ...DEFAULT_MONTHLY, ...(raw?.monthly || {}) } };
  } catch {
    return { daily: DEFAULT_DAILY, monthly: DEFAULT_MONTHLY };
  }
}

export function thumbDailyCap() {
  const v = Number(String(process.env.TUBEX_IMAGE_DAILY_CAP || "").trim());
  return Number.isFinite(v) && v >= 10 ? Math.floor(v) : 50;
}

export function thumbPlanLimits(plan: string) {
  const { daily, monthly } = limitsFromEnv();
  const key = plan in daily ? plan : "free";
  const cap = thumbDailyCap();
  const perDay = Math.max(0, Math.min(Number(daily[key]) || 0, cap));
  const perMonth = Math.max(0, Number(monthly[key]) || 0); // 0 = sem teto mensal
  return { perDay, perMonth, cap };
}

function spDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export type ThumbQuotaStatus = {
  /** included = dentro da cota do plano (sem créditos); credits = cobrar créditos; blocked = teto de 50/dia; open = não deu para contar (libera sem créditos). */
  mode: "included" | "credits" | "blocked" | "open";
  usedToday: number;
  usedMonth: number;
  perDay: number;
  perMonth: number;
  counted: boolean;
};

async function usage(email: string) {
  const today = spDay();
  const monthStart = `${today.slice(0, 7)}-01`;
  const { data, error } = await supabaseAdmin.from("tubex_usage_daily").select("day,count").eq("user_email", email).eq("feature", "image").gte("day", monthStart);
  if (error) throw error;
  let usedToday = 0, usedMonth = 0;
  for (const row of data || []) {
    const n = Number((row as any).count) || 0;
    usedMonth += n;
    if (String((row as any).day) === today) usedToday = n;
  }
  return { usedToday, usedMonth };
}

/** Só lê (para mostrar no painel). Nunca lança erro. */
export async function readThumbQuota(email: string, plan: string) {
  const { perDay, perMonth } = thumbPlanLimits(plan);
  if (plan === "owner" || !email) return { usedToday: 0, usedMonth: 0, perDay, perMonth, unlimited: plan === "owner" };
  try { return { ...(await usage(email)), perDay, perMonth, unlimited: false }; }
  catch { return { usedToday: 0, usedMonth: 0, perDay, perMonth, unlimited: false }; }
}

async function consume(email: string, limit: number) {
  const { data, error } = await supabaseAdmin.rpc("consume_tubex_usage", { p_email: email, p_feature: "image", p_limit: limit });
  if (error) throw error;
  const row: any = Array.isArray(data) ? data[0] : data;
  return { allowed: row?.allowed !== false, used: Number(row?.used) || 0 };
}

/** Reserva 1 thumbnail. Conta sempre no teto de 50/dia, também quando vai cobrar créditos. */
export async function reserveThumb(email: string, plan: string): Promise<ThumbQuotaStatus> {
  const { perDay, perMonth, cap } = thumbPlanLimits(plan);
  const base = { usedToday: 0, usedMonth: 0, perDay, perMonth, counted: false };
  if (plan === "owner" || !email) return { ...base, mode: "open" };
  try {
    const before = await usage(email);
    if (before.usedToday >= cap) return { ...base, ...before, mode: "blocked" };
    const withinPlan = before.usedToday < perDay && (perMonth <= 0 || before.usedMonth < perMonth);
    const result = await consume(email, cap);
    if (!result.allowed) return { ...base, ...before, mode: "blocked" };
    return { ...base, usedToday: result.used, usedMonth: before.usedMonth + 1, counted: true, mode: withinPlan ? "included" : "credits" };
  } catch (error: any) {
    console.warn("[TubeX thumb quota] contagem falhou, liberando:", error?.message || error);
    return { ...base, mode: "open" };
  }
}

/** Devolve 1 da contagem de hoje quando a geração falha. Melhor esforço. */
export async function releaseThumb(email: string, status: ThumbQuotaStatus | null) {
  if (!status?.counted || !email) return;
  try {
    const day = spDay();
    const { data } = await supabaseAdmin.from("tubex_usage_daily").select("count").eq("user_email", email).eq("feature", "image").eq("day", day).maybeSingle();
    const current = Number((data as any)?.count) || 0;
    if (current > 0) await supabaseAdmin.from("tubex_usage_daily").update({ count: current - 1, updated_at: new Date().toISOString() }).eq("user_email", email).eq("feature", "image").eq("day", day).eq("count", current);
  } catch (error: any) {
    console.warn("[TubeX thumb quota] devolução falhou:", error?.message || error);
  }
}
