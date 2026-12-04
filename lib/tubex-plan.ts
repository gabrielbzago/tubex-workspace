import { supabaseAdmin } from "@/lib/supabase-admin";
import { isTubeXOwner } from "@/lib/tubex-owner";

/**
 * Busca de plano do TubeX — a MESMA regra da extensão (background.js 4.4.6).
 *
 * A assinatura pode estar em qualquer e-mail da pessoa (o e-mail do login no
 * site, o e-mail da conta Google vinculada, o e-mail da instalação da extensão
 * ligada a esta conta). Consultamos TODOS e fica o melhor plano. Empate: o
 * primeiro e-mail da lista (o do login) é o preferido.
 *
 * Cada e-mail é consultado no mesmo endpoint que a extensão usa
 * (tubex-backend /api/planoSB, que inclui o fallback do Sheets). Se esse
 * endpoint falhar por rede/erro técnico, repetimos a mesma regra direto no
 * Supabase, para que uma queda do backend nunca rebaixe um assinante.
 */

export const PLAN_RANK: Record<string, number> = { free: 0, start: 1, member: 2, pro: 3, expert: 4, owner: 5 };
export const VALID_PAID_STATUSES = new Set(["active", "approved", "trialing", "past_due"]);
export const OWNER_EMAILS = new Set(
  [process.env.NEXT_PUBLIC_OWNER_EMAIL || "", "gabrielbzago@gmail.com"].map(v => v.trim().toLowerCase()).filter(Boolean)
);

const PLANO_SB_URL = "https://tubex-backend.vercel.app/api/planoSB";
// Mesma chave interna que a extensão já envia para o planoSB.
const PLANO_SB_KEY = "tubex_secure_2026_ultra";
const CACHE_MS = 60_000;

export type PlanLookup = {
  email: string;
  plan: string;
  status: string | null;
  source: "owner_allowlist" | "planoSB" | "sheets" | "supabase" | "none";
  /** false = não deu para saber (erro técnico em todas as fontes). */
  ok: boolean;
};

export type ResolvedPlan = {
  plan: string;
  email: string;
  status: string | null;
  source: PlanLookup["source"];
  checkedEmails: string[];
  results: PlanLookup[];
  /** false = todas as fontes falharam (erro técnico): não dá para afirmar que é Free. */
  ok: boolean;
};

const cache = new Map<string, { at: number; value: PlanLookup }>();

export function normalizeEmail(value: unknown) {
  return String(value || "").trim().toLowerCase();
}

export function normalizePlanName(value: unknown) {
  let plan = String(value || "free").toLowerCase().trim();
  if (plan === "basic" || plan === "starter") plan = "start";
  if (plan === "admin" || plan === "administrator") plan = "owner";
  // Legend/Corporate (futuros) usam os recursos do Expert.
  if (plan === "legend" || plan === "corporate") plan = "expert";
  return PLAN_RANK[plan] === undefined ? "free" : plan;
}

export function planRank(plan: unknown) {
  return PLAN_RANK[normalizePlanName(plan)] ?? 0;
}

/** Escapa curingas do ILIKE (`_` é comum em e-mails e casaria com qualquer caractere). */
function ilikeExact(email: string) {
  return email.replace(/[\\%_]/g, ch => `\\${ch}`);
}

/** Mesma regra do planoSB: owner é permanente; plano pago só vale com status válido. */
export function effectivePlanFromRow(row: { plan?: unknown; status?: unknown } | null | undefined) {
  if (!row) return { plan: "free", status: null as string | null };
  const plan = normalizePlanName(row.plan);
  const status = String(row.status || "inactive").toLowerCase().trim();
  if (plan === "owner") return { plan: "owner", status: "active" };
  if (!VALID_PAID_STATUSES.has(status)) return { plan: "free", status };
  return { plan, status };
}

async function lookupInSupabase(email: string): Promise<PlanLookup> {
  const { data, error } = await supabaseAdmin
    .from("users")
    .select("email,plan,status")
    .ilike("email", ilikeExact(email))
    .limit(5);
  if (error) return { email, plan: "free", status: null, source: "none", ok: false };
  // Linhas duplicadas para o mesmo e-mail: fica a melhor (o planoSB quebraria com maybeSingle).
  let best: PlanLookup = { email, plan: "free", status: null, source: "supabase", ok: true };
  for (const row of data || []) {
    const effective = effectivePlanFromRow(row);
    if (planRank(effective.plan) > planRank(best.plan)) best = { email, ...effective, source: "supabase", ok: true };
    else if (best.status === null) best.status = effective.status;
  }
  return best;
}

async function lookupInPlanoSB(email: string): Promise<PlanLookup | null> {
  try {
    const response = await fetch(PLANO_SB_URL, {
      method: "POST",
      // [auth 2026-12-04] Chave de servidor (TUBEX_SERVER_KEY): o backend confia nesta
      // consulta servidor→servidor mesmo com TUBEX_REQUIRE_AUTH=1.
      headers: { "Content-Type": "application/json", "x-api-key": PLANO_SB_KEY, ...(process.env.TUBEX_SERVER_KEY ? { "x-tubex-server-key": String(process.env.TUBEX_SERVER_KEY).trim() } : {}) },
      body: JSON.stringify({ email }),
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    if (!response.ok) return null;
    const data = await response.json().catch(() => null);
    // Mesma leitura da extensão: success:false ou fallback técnico com free = "não sei".
    if (!data || data.success === false) return null;
    const rawPlan = data.plan || data.plano || "free";
    if (data.fallback === true && data.source !== "sheets" && normalizePlanName(rawPlan) === "free") return null;
    const status = data.status ? String(data.status).toLowerCase().trim() : null;
    let plan = normalizePlanName(rawPlan);
    if (plan !== "owner" && status && !VALID_PAID_STATUSES.has(status)) plan = "free";
    return { email, plan, status, source: data.source === "sheets" ? "sheets" : "planoSB", ok: true };
  } catch {
    return null;
  }
}

export async function lookupPlanByEmail(rawEmail: string): Promise<PlanLookup> {
  const email = normalizeEmail(rawEmail);
  if (!email) return { email: "", plan: "free", status: null, source: "none", ok: true };
  if (OWNER_EMAILS.has(email)) return { email, plan: "owner", status: "active", source: "owner_allowlist", ok: true };

  const hit = cache.get(email);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  // O planoSB não vê linhas duplicadas e não lê o Supabase quando cai; por isso
  // a leitura direta também entra na disputa e o melhor resultado vence.
  const [remote, local] = await Promise.all([lookupInPlanoSB(email), lookupInSupabase(email)]);
  let value: PlanLookup = local;
  if (remote && (planRank(remote.plan) > planRank(local.plan) || !local.ok)) value = remote;
  if (value.ok) cache.set(email, { at: Date.now(), value });
  return value;
}

export async function resolveBestPlan(emails: string[]): Promise<ResolvedPlan> {
  const unique = [...new Set(emails.map(normalizeEmail).filter(Boolean))];
  if (!unique.length) return { plan: "free", email: "", status: null, source: "none", checkedEmails: [], results: [], ok: true };
  const results = await Promise.all(unique.map(email => lookupPlanByEmail(email)));
  let best = results[0];
  for (const result of results) {
    if (planRank(result.plan) > planRank(best.plan)) best = result;
  }
  // Achou plano pago em algum e-mail = certo. Free só é "certo" se alguma fonte respondeu.
  const ok = planRank(best.plan) > 0 || results.some(result => result.ok);
  return { plan: best.plan, email: best.email, status: best.status, source: best.source, checkedEmails: unique, results, ok };
}

type AuthLikeUser = {
  id?: string | null;
  email?: string | null;
  user_metadata?: Record<string, unknown> | null;
  /** Só o servidor grava app_metadata: e-mails de compra confirmados por código. */
  app_metadata?: Record<string, unknown> | null;
  identities?: Array<{ id?: string | null; provider?: string | null; identity_data?: Record<string, unknown> | null; email?: string | null }> | null;
};

/** E-mails de compra que a pessoa confirmou por código (POST /api/account/plan-link). */
export function linkedPlanEmails(user: AuthLikeUser): string[] {
  const raw = user.app_metadata?.tubex_plan_emails;
  return Array.isArray(raw) ? raw.map(normalizeEmail).filter(Boolean).slice(0, 5) : [];
}

/**
 * Todos os e-mails que comprovadamente pertencem a esta conta:
 * 1. e-mail do login no site (Supabase Auth) — preferido em empate;
 * 2. e-mails das identidades vinculadas (Google, e-mail/senha);
 * 3. e-mail da linha em `users` com o mesmo id;
 * 4. e-mails Google verificados das instalações da extensão ligadas a esta conta.
 */
export async function collectAccountEmails(user: AuthLikeUser): Promise<string[]> {
  const emails: string[] = [normalizeEmail(user.email)];
  emails.push(normalizeEmail(user.user_metadata?.email));
  emails.push(...linkedPlanEmails(user));
  const googleSubs = new Set<string>();
  for (const identity of user.identities || []) {
    emails.push(normalizeEmail(identity?.identity_data?.email));
    emails.push(normalizeEmail(identity?.email));
    if (String(identity?.provider || "") === "google") {
      const sub = String(identity?.identity_data?.sub || identity?.identity_data?.provider_id || identity?.id || "").trim();
      if (/^\d{6,30}$/.test(sub)) googleSubs.add(sub);
    }
  }

  const userIds = new Set<string>();
  if (user.id) {
    userIds.add(user.id);
    try {
      const { data } = await supabaseAdmin.from("users").select("id,email").eq("id", user.id).maybeSingle();
      if (data?.email) emails.push(normalizeEmail(data.email));
    } catch {}
  }
  const loginEmail = normalizeEmail(user.email);
  if (loginEmail) {
    try {
      const { data } = await supabaseAdmin.from("users").select("id").ilike("email", ilikeExact(loginEmail)).limit(5);
      for (const row of data || []) if (row?.id) userIds.add(String(row.id));
    } catch {}
  }
  const lookups: PromiseLike<void>[] = [];
  if (userIds.size) {
    // Instalações da extensão ligadas a esta conta do site.
    lookups.push(supabaseAdmin.from("tubex_installations").select("email").in("user_id", [...userIds]).limit(20)
      .then(({ data }) => { for (const row of data || []) emails.push(normalizeEmail(row?.email)); }, () => {}));
    // Conta Google que autorizou cada canal do YouTube conectado (pode ser outro e-mail).
    lookups.push(supabaseAdmin.from("tubex_google_channels").select("google_email").in("user_id", [...userIds]).limit(20)
      .then(({ data }) => { for (const row of data || []) emails.push(normalizeEmail((row as any)?.google_email)); }, () => {}));
  }
  if (googleSubs.size) {
    // Mesma conta Google na extensão (instalação ainda não ligada ao site).
    lookups.push(supabaseAdmin.from("tubex_installations").select("email").in("google_sub", [...googleSubs]).limit(20)
      .then(({ data }) => { for (const row of data || []) emails.push(normalizeEmail(row?.email)); }, () => {}));
  }
  await Promise.all(lookups);
  return [...new Set(emails.filter(email => email.includes("@")))].slice(0, 12);
}

export async function resolveAccountPlan(user: AuthLikeUser): Promise<ResolvedPlan> {
  const checkedEmails = await collectAccountEmails(user);
  // Owner é uma permissão da conta TubeX (Supabase Auth), não do canal YouTube ativo.
  if (await isTubeXOwner(user)) {
    return {
      plan: "owner",
      email: normalizeEmail(user.email) || checkedEmails[0] || "",
      status: "active",
      source: "owner_allowlist",
      checkedEmails,
      results: checkedEmails.map(email => ({
        email, plan: "owner", status: "active", source: "owner_allowlist" as const, ok: true,
      })),
      ok: true,
    };
  }
  return resolveBestPlan(checkedEmails);
}

/** Plano usado pelos recursos do site (owner/admin contam como expert). */
export function featurePlan(plan: string): "free" | "start" | "pro" | "expert" {
  const normalized = normalizePlanName(plan);
  if (normalized === "owner") return "expert";
  if (normalized === "member") return "pro";
  return normalized as "free" | "start" | "pro" | "expert";
}

/**
 * Plano dos recursos (pesquisa, tags, trends, concorrentes) com a MESMA busca da
 * barra lateral e do TubeX AI: todos os e-mails da conta + planoSB + status.
 * Antes essas rotas liam só users.plan pelo id/e-mail do login, sem status, e
 * quem assinou pela extensão com outro e-mail ficava Free nelas.
 */
export async function resolveFeaturePlan(user: AuthLikeUser) {
  try {
    const resolved = await resolveAccountPlan(user);
    return featurePlan(resolved.plan);
  } catch {
    return "free" as const;
  }
}

/** Análises SEO por dia, como na página de planos (0 = ilimitado). */
export const SEO_DAILY_LIMITS: Record<"free" | "start" | "pro" | "expert", number> = { free: 10, start: 30, pro: 50, expert: 0 };

export function seoLimitMessage(plan: "free" | "start" | "pro" | "expert") {
  const limit = SEO_DAILY_LIMITS[plan];
  return plan === "free"
    ? `Você usou suas ${limit} análises gratuitas de hoje.`
    : `Você atingiu o limite de ${limit} análises de hoje do plano ${plan === "start" ? "Start" : "Pro"}.`;
}
