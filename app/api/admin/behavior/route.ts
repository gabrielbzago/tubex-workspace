import { NextResponse } from "next/server";
import { cachedOwnerReport } from "@/lib/tubex-route-cache";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getAuthenticatedUser } from "@/lib/tubex-backend";
import { isTubeXOwner } from "@/lib/tubex-owner";

import { fetchAllPages } from "@/lib/tubex-paged";
import { fetchStripeSubscriptions, reconcileSubscribers, issueText, type StripeSubLite } from "@/lib/tubex-stripe-reconcile";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const DAY = 86_400_000;
const TZ = "America/Sao_Paulo";
const PAID_PLANS = new Set(["start", "member", "pro", "expert", "legend", "corporate"]);
const VALID_STATUSES = new Set(["active", "approved", "trialing", "past_due"]);
const OWNER_EMAILS = [
  process.env.OWNER_EMAILS || "",
  process.env.OWNER_EMAIL || "",
  process.env.NEXT_PUBLIC_OWNER_EMAIL || "",
  "gabrielbzago@gmail.com",
].join(",").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);

const str = (v: any) => String(v ?? "").trim();
const emailKey = (v: any) => str(v).toLowerCase();
const ms = (v: any) => {
  const n = Date.parse(str(v));
  return Number.isFinite(n) ? n : 0;
};
const iso = (v: any) => ms(v) ? new Date(ms(v)).toISOString() : null;
const daysAgo = (v: any, now: number) => ms(v) ? Math.max(0, Math.floor((now - ms(v)) / DAY)) : null;
const dayKey = (value: any) => {
  const time = ms(value);
  if (!time) return "";
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(time));
};
const maxDate = (...values: any[]) => {
  const valid = values.map(iso).filter(Boolean) as string[];
  return valid.sort((a, b) => ms(b) - ms(a))[0] || null;
};
const minDate = (...values: any[]) => {
  const valid = values.map(iso).filter(Boolean) as string[];
  return valid.sort((a, b) => ms(a) - ms(b))[0] || null;
};
const displayName = (row: any, auth: any) =>
  str(row?.name || row?.full_name || auth?.user_metadata?.full_name || auth?.user_metadata?.name || auth?.email?.split("@")[0] || row?.email || "Sem nome");

// [owner 2026-12-04] Mesma trava das outras rotas de admin: usuário autenticado pelo servidor
// (token Bearer validado no Supabase) + isTubeXOwner. Antes comparava só user.email / role / linha
// de users, e recusava canal de marca (conta sem e-mail ou com e-mail técnico).
async function getOwner(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user?.id) return null;
  return (await isTubeXOwner(user)) ? user : null;
}

async function fetchAll(table: string, columns = "*", pageSize = 1000, maxRows = 50000, orderBy?: string) {
  const rows: any[] = [];
  for (let from = 0; from < maxRows; from += pageSize) {
    let query = (supabaseAdmin as any).from(table).select(columns);
    // Sem ordem, o corte de maxRows podia deixar de fora justamente os eventos mais recentes.
    if (orderBy) query = query.order(orderBy, { ascending: false }).order("id", { ascending: false });
    const { data, error } = await query.range(from, from + pageSize - 1);
    if (error) {
      console.warn(`[admin behavior] ${table} unavailable:`, error.message);
      return rows;
    }
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

/**
 * Eventos mais recentes primeiro, em páginas paralelas e com limite de tempo.
 * A versão anterior lia 150 mil linhas ordenadas, uma página por vez, e estourava
 * o tempo da Vercel (a página recebia "An error occurred..." em vez de JSON).
 */
async function fetchRecentEvents() {
  const columns = "id,user_id,install_id,session_id,event_name,module,properties,created_at";
  // O painel usa eventos recentes para recência e os eventos úteis de produto
  // para módulos. Não varra indefinidamente a tabela nem conte ruído técnico.
  const since = new Date(Date.now() - 180 * DAY).toISOString();
  const excluded = "(api_request_succeeded,api_error,heartbeat,sync,sync_success,session_started)";
  let total: number | null = null;
  try {
    const { count, error } = await supabaseAdmin.from("tubex_events").select("id", { count: "estimated", head: true })
      .gte("created_at", since).not("event_name", "in", excluded);
    if (!error && typeof count === "number") total = count;
  } catch { /* segue sem total */ }
  const { rows, error, truncated } = await fetchAllPages(
    (from, to) => (supabaseAdmin as any).from("tubex_events").select(columns)
      .gte("created_at", since).not("event_name", "in", excluded)
      .order("created_at", { ascending: false }).order("id", { ascending: false }).range(from, to),
    { maxRows: 20_000, total: total ?? 20_000, concurrency: 8, timeBudgetMs: 15_000 },
  );
  if (error) console.warn("[admin behavior] tubex_events parcial:", error);
  return { rows, truncated: truncated || total === null || total > 20_000 };
}


/** Desinstalações registradas pela página de desinstalação da extensão (todas, sem recorte). */
async function fetchUninstalls() {
  const { rows, error } = await fetchAllPages(
    (from, to) => (supabaseAdmin as any).from("tubex_events").select("install_id,user_id,created_at")
      .eq("event_name", "extension_uninstalled").order("created_at", { ascending: false }).range(from, to),
    { maxRows: 20_000, timeBudgetMs: 8_000 },
  );
  if (error) console.warn("[admin behavior] desinstalações:", error);
  return rows;
}

async function fetchAuthUsers() {
  const users: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) {
      console.warn("[admin behavior] Auth users unavailable:", error.message);
      break;
    }
    const batch = data?.users || [];
    users.push(...batch);
    if (batch.length < 1000) break;
  }
  return users;
}

// Eventos que acontecem sozinhos ou só por abrir algo (não provam que a pessoa usou um recurso).
const PASSIVE_EVENTS = new Set(["module_opened", "module_closed", "extension_started", "extension_updated", "youtube_opened", "summary_viewed",
  "welcome_opened", "welcome_skipped", "welcome_completed", "creator_workspace_opened", "chat_opened", "ai_chat_opened", "upgrade_prompt_viewed", "pricing_viewed"]);
const EXTENSION_SILENT_DAYS = 7;
// Início da telemetria (tubex_events). Antes disso o uso não foi registrado.
const TELEMETRY_START = Date.parse("2026-11-14T00:00:00-03:00");
const NEW_SUBSCRIBER_DAYS = 7;
const GENERIC_NAMES = new Set(["sem nome", "cliente", "usuario", "user", "teste", "test", "admin"]);
/** Nome completo normalizado (sem acento, minúsculo). Só nomes com 2+ palavras servem para ligar contas. */
function nameKey(value: any) {
  const raw = str(value);
  if (!raw || raw.includes("@")) return "";
  const key = raw.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (GENERIC_NAMES.has(key) || key.split(" ").filter((w) => w.length >= 2).length < 2) return "";
  return key;
}

function normalizePlan(value: any) {
  const plan = str(value || "free").toLowerCase();
  if (plan === "basic" || plan === "starter") return "start";
  if (plan === "legend" || plan === "corporate") return "expert";
  return plan || "free";
}
function moduleLabel(value: string) {
  const labels: Record<string, string> = {
    seo_explorer: "SEO Explorer", seo_search: "SEO de Pesquisa", youtube_analytics: "Analytics do YouTube",
    intelligence_center: "Otimizar vídeos", achievements: "Conquistas", affiliate: "Afiliados",
    account: "Conta e assinatura", support: "Suporte", research: "Pesquisa", dashboard: "Dashboard",
    creator_workspace: "Área do Criador", billing: "Planos e pagamentos", keyword: "Palavras-chave",
    keyword_explorer: "Keyword Explorer", analytics: "Analytics", ai: "Inteligência Artificial", ai_chat: "TubeX AI Chat",
    video_editor: "Editor de vídeo", title_ai: "Gerador de títulos", thumbnail_ai: "Gerador de thumbnails",
    tags_editor: "Editor de tags", description_ai: "Gerador de descrição",
    seo_keyword: "Pesquisa de palavra-chave", seo_tags: "Gerador de tags", seo_ideas: "Ideias de vídeo",
    seo_trends: "Google Trends", creator_outliers: "Vídeos fora da curva (Outliers)",
  };
  return labels[value] || value.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
function eventLabel(name: string) {
  const labels: Record<string, string> = {
    login_success: "Login realizado", module_opened: "Módulo aberto", upgrade_clicked: "Clique em upgrade",
    checkout_started: "Checkout iniciado", checkout_start: "Checkout iniciado",
    subscription_created: "Assinatura criada", subscription_canceled: "Assinatura cancelada",
    payment_failed: "Pagamento recusado", quota_limit_reached: "Limite atingido",
    tool_used: "Ferramenta usada",
  };
  return labels[name] || name.replace(/[_-]+/g, " ");
}
function eventSurface(event: any): "Site" | "Extensão" | "Origem desconhecida" {
  const source = str(event?.properties?.source).toLowerCase();
  if (/extension|chrome|tubex_extension/.test(source)) return "Extensão";
  if (/web|site|dashboard/.test(source) || str(event?.install_id).startsWith("web-")) return "Site";
  return event?.install_id ? "Extensão" : "Origem desconhecida";
}

/**
 * [uso do site 2026-12-08] Pedidos de IA feitos NO SITE (Chat e Thumbnail), com ferramenta e
 * créditos. A IA da extensão não passa por aqui: ela conta em tubex_usage_daily (backend).
 * Sem a tabela, devolve vazio e o painel segue funcionando.
 */
async function fetchSiteAiLog() {
  const since = new Date(Date.now() - 180 * DAY).toISOString();
  const { rows, error } = await fetchAllPages(
    (from, to) => (supabaseAdmin as any).from("tubex_ai_chat_log").select("user_id,email,kind,action,mode,ok,credits,created_at")
      .gte("created_at", since).order("created_at", { ascending: false }).range(from, to),
    { maxRows: 20_000, timeBudgetMs: 8_000 },
  );
  if (error) console.warn("[admin behavior] tubex_ai_chat_log parcial:", error);
  return rows || [];
}
const SITE_AI_LABELS: Record<string, string> = {
  thumbnail: "Thumbnail com IA", chat: "Conversa no TubeX AI", title: "Títulos", titles: "Títulos", description: "Descrição",
  script: "Roteiro", ideas: "Ideias", tags: "Tags", seo: "SEO", analysis: "Análise do canal", analytics: "Análise do canal",
};
const siteAiLabel = (row: any) => {
  if (str(row.kind) === "thumbnail") return "Thumbnail com IA";
  const action = str(row.action || row.mode).toLowerCase();
  return `TubeX AI${action ? ` · ${SITE_AI_LABELS[action] || action.replace(/[_-]+/g, " ")}` : ""}`;
};
const EXT_AI_LABELS: Record<string, string> = { ai: "IA de texto (títulos, descrição, roteiro…)", image: "Imagens / thumbnails" };

async function buildReport(request: Request) {
  const owner = await getOwner(request);
  if (!owner) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const url = new URL(request.url);
  const segment = url.searchParams.get("segment") === "free" ? "free" : "subscribers";
  const now = Date.now();
  const cutoff30 = now - 30 * DAY;
  const cutoff7 = now - 7 * DAY;

  // A base é reconstruída a partir de users + Auth. Não depende de eventos recentes.
  const [userRows, authUsers, eventResult, installations, referrals, sales, aiCreditRows, cancellationRows, stripeFetch, uninstallRows, siteAiRows, extUsageRows] = await Promise.all([
    fetchAll("users", "*"),
    fetchAuthUsers(),
    fetchRecentEvents(),
    fetchAll("tubex_installations", "install_id,google_sub,email,name,picture,user_id,extension_version,first_seen,last_seen"),
    fetchAll("affiliate_referrals", "id,referred_email,referred_name,plan,status,stripe_subscription_id,updated_at,created_at"),
    fetchAll("affiliate_sales", "id,customer_email,customer_name,plan,status,stripe_subscription_id,last_payment_date,created_at"),
    fetchAll("tubex_ai_credit_usage", "user_id,used,updated_at"),
    fetchAll("cancellation_requests", "id,user_id,account_email,stripe_subscription_id,reason,feedback,improvement,status,created_at,completed_at,period_end"),
    fetchStripeSubscriptions(),
    fetchUninstalls().catch(() => [] as any[]),
    fetchSiteAiLog().catch(() => [] as any[]),
    fetchAll("tubex_usage_daily", "user_email,feature,day,count,updated_at").catch(() => [] as any[]),
  ]);
  const stripeSubs: StripeSubLite[] = stripeFetch.subs;
  const stripeById = new Map(stripeSubs.map((s) => [s.id, s]));
  const stripeByCustomer = new Map<string, StripeSubLite[]>();
  const stripeByEmail = new Map<string, StripeSubLite[]>();
  for (const sub of stripeSubs) {
    if (sub.customer) stripeByCustomer.set(sub.customer, [...(stripeByCustomer.get(sub.customer) || []), sub]);
    if (sub.email) stripeByEmail.set(sub.email, [...(stripeByEmail.get(sub.email) || []), sub]);
  }
  const uninstallByInstall = new Map<string, string>();
  for (const row of uninstallRows) {
    const id = str(row.install_id);
    if (id && (!uninstallByInstall.has(id) || ms(row.created_at) > ms(uninstallByInstall.get(id)))) uninstallByInstall.set(id, row.created_at);
  }
  const eventRows = eventResult.rows;
  // Último uso da IA (Chat/Thumbnail) por conta, a partir do consumo de créditos.
  const lastAiByUser = new Map<string, string>();
  for (const row of aiCreditRows) {
    if (!row?.user_id || !Number(row.used)) continue;
    const prev = lastAiByUser.get(row.user_id);
    if (!prev || ms(row.updated_at) > ms(prev)) lastAiByUser.set(row.user_id, row.updated_at);
  }
  const fmtBR = (v: any) => ms(v) ? new Date(ms(v)).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

  type Bucket = { key: string; email: string; emails: Set<string>; ids: Set<string>; row: any; auth: any; installs: any[]; events: any[]; referrals: any[]; sales: any[]; cancellations: any[] };
  const buckets = new Map<string, Bucket>();
  const idToKey = new Map<string, string>();
  const emailToKey = new Map<string, string>();
  const installToKey = new Map<string, string>();

  const ensure = (emailValue: any, idValue?: any) => {
    const email = emailKey(emailValue);
    const id = str(idValue);
    // Um usuário pode entrar no site com um e-mail e na extensão com outro.
    // Quando o user_id autenticado coincide, os dois e-mails pertencem à mesma conta.
    const key = (id && idToKey.get(id)) || (email && emailToKey.get(email)) ||
      (email ? `email:${email}` : id ? `id:${id}` : "");
    if (!key) return null;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, email, emails: new Set(), ids: new Set(), row: null, auth: null, installs: [], events: [], referrals: [], sales: [], cancellations: [] };
      buckets.set(key, bucket);
    }
    if (email) {
      bucket.emails.add(email);
      emailToKey.set(email, key);
      if (!bucket.email) bucket.email = email;
    }
    if (id) { bucket.ids.add(id); idToKey.set(id, key); }
    return bucket;
  };

  for (const auth of authUsers) {
    const bucket = ensure(auth.email, auth.id);
    if (!bucket) continue;
    bucket.auth = auth;
    if (auth.id) idToKey.set(String(auth.id), bucket.key);
  }
  for (const row of userRows) {
    const bucket = ensure(row.email, row.id);
    if (!bucket) continue;
    // Keep the richest existing users row if duplicate e-mails exist.
    if (!bucket.row || (normalizePlan(row.plan) !== "free" && normalizePlan(bucket.row.plan) === "free")) bucket.row = row;
    if (row.id) idToKey.set(String(row.id), bucket.key);
  }
  for (const install of installations) {
    const bucket = ensure(install.email, install.user_id);
    if (!bucket) continue;
    bucket.installs.push(install);
    installToKey.set(String(install.install_id), bucket.key);
  }
  for (const referral of referrals) {
    const bucket = ensure(referral.referred_email);
    if (bucket) bucket.referrals.push(referral);
  }
  for (const sale of sales) {
    const bucket = ensure(sale.customer_email);
    if (bucket) bucket.sales.push(sale);
  }
  for (const cancellation of cancellationRows) {
    const bucket = ensure(cancellation.account_email, cancellation.user_id);
    if (bucket) bucket.cancellations.push(cancellation);
  }
  for (const event of eventRows) {
    const props = event.properties && typeof event.properties === "object" ? event.properties : {};
    const key = (event.user_id && idToKey.get(String(event.user_id))) ||
      (event.install_id && installToKey.get(String(event.install_id))) ||
      (props.email && emailToKey.get(emailKey(props.email))) ||
      (String(event.install_id || "").startsWith("web-") && idToKey.get(String(event.install_id).slice(4)));
    if (key) buckets.get(key)?.events.push(event);
  }

  // [uso do site 2026-12-08] IA do site (por conta) e IA da extensão (por e-mail, contagem diária).
  const siteAiByKey = new Map<string, any[]>();
  for (const row of siteAiRows as any[]) {
    const key = (row.user_id && idToKey.get(String(row.user_id))) || (row.email && emailToKey.get(emailKey(row.email)));
    if (!key) continue;
    if (!siteAiByKey.has(key)) siteAiByKey.set(key, []);
    siteAiByKey.get(key)!.push(row);
  }
  const extUsageByKey = new Map<string, any[]>();
  for (const row of extUsageRows as any[]) {
    const key = row.user_email && emailToKey.get(emailKey(row.user_email));
    if (!key || !Number(row.count)) continue;
    if (!extUsageByKey.has(key)) extUsageByKey.set(key, []);
    extUsageByKey.get(key)!.push(row);
  }

  // [conferência Stripe 2026-12-09] Assinante atual = assinatura viva no Stripe (cada uma contada
  // uma vez) ou plano pago sem nenhum vínculo Stripe (manual). Cadastro pago com assinatura
  // encerrada deixa de contar e aparece como "cancelado mantendo o plano".
  const ownerOf = (email: string, row: any) => OWNER_EMAILS.includes(email) || normalizePlan(row.plan) === "owner" || row.is_owner === true || row.is_admin === true || [row.role, row.user_role, row.account_role].some((value) => ["owner", "admin", "administrator"].includes(str(value).toLowerCase()));
  const stripeReady = stripeFetch.ok && stripeFetch.complete;
  const reconcile = reconcileSubscribers([...buckets.values()].map((bucket) => {
    const row = bucket.row || {};
    const email = bucket.email || emailKey(bucket.auth?.email);
    return {
      key: bucket.key, email, name: displayName(row, bucket.auth), emails: [...bucket.emails],
      rowPlan: str(row.plan).toLowerCase(), rowStatus: str(row.status).toLowerCase(),
      stripeSubscriptionId: str(row.stripe_subscription_id) || null, stripeCustomerId: str(row.stripe_customer_id) || null,
      isOwner: ownerOf(email, row),
    };
  }), stripeFetch);

  const accounts = [];
  let legacyAccounts = 0;
  let accountsWithoutEvents = 0;

  for (const bucket of buckets.values()) {
    const row = bucket.row || {};
    const auth = bucket.auth || null;
    const email = bucket.email || emailKey(auth?.email);
    if (!email) continue;

    const rawPlan = normalizePlan(row.plan);
    const rowStatus = str(row.status || "").toLowerCase();
    const stripeSubId = str(row.stripe_subscription_id);
    const salesHistory = bucket.sales.length > 0;
    const historicPlan = normalizePlan(
      [...bucket.sales]
        .sort((a, b) => ms(b.updated_at || b.last_payment_date || b.created_at) - ms(a.updated_at || a.last_payment_date || a.created_at))
        .find((x) => PAID_PLANS.has(normalizePlan(x.plan)))?.plan || rawPlan
    );
    // The users row is the entitlement source of truth. Affiliate referrals
    // describe attribution/conversion and must never promote a free account.
    const rec = reconcile.byKey.get(bucket.key);
    const stripePlan = normalizePlan(rec?.planHint || "");
    const effectivePlan = PAID_PLANS.has(rawPlan) ? rawPlan
      : stripeReady && rec?.counted ? (PAID_PLANS.has(historicPlan) ? historicPlan : PAID_PLANS.has(stripePlan) ? stripePlan : "start")
      : rawPlan;
    const billingStatus = rowStatus;
    const isOwner = OWNER_EMAILS.includes(email) || rawPlan === "owner" || row.is_owner === true || row.is_admin === true || [row.role, row.user_role, row.account_role].some((value) => ["owner", "admin", "administrator"].includes(str(value).toLowerCase()));
    const rowCurrent = !isOwner && PAID_PLANS.has(effectivePlan) &&
      (VALID_STATUSES.has(billingStatus) || (!rowStatus && Boolean(stripeSubId)));
    // Sem leitura completa do Stripe, volta à regra antiga (só o cadastro).
    const currentSubscriber = stripeReady ? Boolean(!isOwner && rec?.counted) : rowCurrent;
    const accessIssues = stripeReady && rec ? rec.issues.filter((i) => i !== "manual") : [];
    const formerSubscriber = !isOwner && !currentSubscriber && (
      Boolean(stripeSubId) || salesHistory || rowCurrent ||
      (PAID_PLANS.has(rawPlan) && ["canceled", "cancelled", "inactive", "expired"].includes(billingStatus))
    );
    const isSubscriber = currentSubscriber || formerSubscriber || isOwner;
    const plan = isOwner ? "owner" : currentSubscriber ? effectivePlan : formerSubscriber ? (PAID_PLANS.has(historicPlan) ? historicPlan : "assinante anterior") : "free";

    const events = bucket.events.sort((a, b) => ms(a.created_at) - ms(b.created_at));
    const nonUsageEvents = new Set(["extension_uninstalled", "extension_updated", "login_success", "logout", "session_started", "install", "installed", "extension_installed", "payment_succeeded", "subscription_created", "subscription_canceled", "checkout_started", "webhook_received", "heartbeat", "sync", "sync_success"]);
    const resourceEvents = events.filter((e) => {
      const name = str(e.event_name).toLowerCase();
      const module = str(e.module).toLowerCase();
      return !nonUsageEvents.has(name) && !/^(login|auth_login)$/.test(name) && !["billing", "auth", "system", "subscription", "installation"].includes(module);
    });
    // Ação real = recurso usado (pesquisa, análise, IA, clique). Aberturas de módulo/extensão ficam à parte.
    const actionEvents = resourceEvents.filter((e) => !PASSIVE_EVENTS.has(str(e.event_name).toLowerCase()));
    const openEvents = resourceEvents.filter((e) => PASSIVE_EVENTS.has(str(e.event_name).toLowerCase()));
    const loginEvents = events.filter((e) => /login|auth_login/i.test(str(e.event_name)));
    const usage30 = resourceEvents.filter((e) => ms(e.created_at) >= cutoff30);
    const usage7 = resourceEvents.filter((e) => ms(e.created_at) >= cutoff7);
    const moduleMap = new Map<string, { key: string; name: string; count: number; lastUsedAt: string; siteCount: number; extensionCount: number; unknownSourceCount: number }>();
    for (const event of resourceEvents) {
      const key = str(event.module || event.event_name || "outro");
      const current = moduleMap.get(key) || { key, name: moduleLabel(key), count: 0, lastUsedAt: str(event.created_at), siteCount: 0, extensionCount: 0, unknownSourceCount: 0 };
      current.count += 1;
      if (eventSurface(event) === "Site") current.siteCount += 1;
      else if (eventSurface(event) === "Extensão") current.extensionCount += 1;
      else current.unknownSourceCount += 1;
      if (ms(event.created_at) > ms(current.lastUsedAt)) current.lastUsedAt = str(event.created_at);
      moduleMap.set(key, current);
    }
    const modules = [...moduleMap.values()].sort((a, b) => b.count - a.count);
    const days = [...new Set(resourceEvents.map((e) => dayKey(e.created_at)).filter(Boolean))];
    const days30 = [...new Set(usage30.map((e) => dayKey(e.created_at)).filter(Boolean))];
    const sessionsMap = new Map<string, any[]>();
    for (const event of resourceEvents) {
      const sessionKey = str(event.session_id || `day:${dayKey(event.created_at)}`);
      if (!sessionsMap.has(sessionKey)) sessionsMap.set(sessionKey, []);
      sessionsMap.get(sessionKey)!.push(event);
    }
    const sessions = [...sessionsMap.entries()].map(([id, items]) => ({
      id,
      startedAt: minDate(...items.map((x) => x.created_at)),
      lastActivityAt: maxDate(...items.map((x) => x.created_at)),
      actions: items.length,
      modules: [...new Set(items.map((x) => str(x.module || x.event_name)))].map((name) => ({
        name: moduleLabel(name),
        count: items.filter((x) => str(x.module || x.event_name) === name).length,
      })),
    })).sort((a, b) => ms(b.lastActivityAt) - ms(a.lastActivityAt));

    const quotaEvents = events.filter((e) => /quota|limit_reached|limit_hit|usage_limit/i.test(str(e.event_name)));
    const quotaMap = new Map<string, number>();
    for (const event of quotaEvents) {
      const props = event.properties || {};
      const feature = str(props.feature || props.resource || event.module || "Limite do plano");
      quotaMap.set(feature, (quotaMap.get(feature) || 0) + 1);
    }
    const upgradeEvents = events.filter((e) => /upgrade_clicked|upgrade_cta_clicked|subscribe_clicked/i.test(str(e.event_name)));
    const checkoutEvents = events.filter((e) => /checkout_started|checkout_start|checkout_opened/i.test(str(e.event_name)));
    const paymentFailures = events.filter((e) => /payment_failed|invoice_payment_failed/i.test(str(e.event_name))).length;
    const paymentEvents = events.filter((e) => /checkout|payment|subscription|invoice|cancel/i.test(str(e.event_name)))
      .map((e) => ({
        eventName: str(e.event_name),
        label: eventLabel(str(e.event_name)),
        at: str(e.created_at),
        plan: str(e.properties?.plan) || null,
        source: str(e.properties?.source) || null,
      }));
    for (const request of bucket.cancellations) {
      paymentEvents.push({ eventName: "cancellation_requested", label: "Cancelamento solicitado", at: str(request.created_at), plan: null, source: str(request.reason) || null });
      if (request.completed_at) paymentEvents.push({ eventName: "cancellation_completed", label: "Cancelamento concluído", at: str(request.completed_at), plan: null, source: str(request.reason) || null });
    }
    paymentEvents.sort((a, b) => ms(b.at) - ms(a.at));

    const installLastSeen = maxDate(...bucket.installs.map((x) => x.last_seen));
    const authLastLogin = iso(auth?.last_sign_in_at);
    const eventLastLogin = maxDate(...loginEvents.map((x) => x.created_at));
    const lastLoginAt = maxDate(authLastLogin, eventLastLogin);
    const lastResourceAt = maxDate(...resourceEvents.map((x) => x.created_at));
    const latestResourceEvent = [...resourceEvents].sort((a, b) => ms(b.created_at) - ms(a.created_at))[0] || null;
    const lastAiAt = maxDate(...[...bucket.ids].map((id) => lastAiByUser.get(id)));
    // [uso do site 2026-12-08] Site e extensão separados: ações, aberturas, ferramentas e IA.
    const surfaceSummary = (surface: "Site" | "Extensão") => {
      const own = resourceEvents.filter((e) => eventSurface(e) === surface);
      const acts = own.filter((e) => !PASSIVE_EVENTS.has(str(e.event_name).toLowerCase()));
      const opens = own.filter((e) => PASSIVE_EVENTS.has(str(e.event_name).toLowerCase()));
      const tools = new Map<string, { name: string; actions: number; opens: number; actions30: number; lastAt: string | null }>();
      for (const e of own) {
        const key = str(e.module || e.event_name || "outro");
        const t = tools.get(key) || { name: moduleLabel(key), actions: 0, opens: 0, actions30: 0, lastAt: null as string | null };
        if (PASSIVE_EVENTS.has(str(e.event_name).toLowerCase())) t.opens += 1;
        else { t.actions += 1; if (ms(e.created_at) >= cutoff30) t.actions30 += 1; }
        t.lastAt = maxDate(t.lastAt, e.created_at);
        tools.set(key, t);
      }
      const logins = loginEvents.filter((e) => eventSurface(e) === surface);
      return {
        actions: acts.length,
        actions30: acts.filter((e) => ms(e.created_at) >= cutoff30).length,
        opens: opens.length,
        logins: logins.length,
        lastActionAt: maxDate(...acts.map((e) => e.created_at)),
        lastOpenAt: maxDate(...opens.map((e) => e.created_at)),
        lastLoginAt: maxDate(...logins.map((e) => e.created_at)),
        activeDays: new Set(own.map((e) => dayKey(e.created_at)).filter(Boolean)).size,
        tools: [...tools.values()].sort((a, b) => (b.actions - a.actions) || (b.opens - a.opens) || (ms(b.lastAt) - ms(a.lastAt))).slice(0, 12),
      };
    };
    const siteSurface = surfaceSummary("Site");
    const extSurface = surfaceSummary("Extensão");
    const siteAi = siteAiByKey.get(bucket.key) || [];
    const siteAiTools = new Map<string, { name: string; requests: number; ok: number; credits: number; credits30: number; lastAt: string | null }>();
    for (const r of siteAi) {
      const name = siteAiLabel(r);
      const t = siteAiTools.get(name) || { name, requests: 0, ok: 0, credits: 0, credits30: 0, lastAt: null as string | null };
      t.requests += 1; if (r.ok) t.ok += 1;
      const c = Number(r.credits) || 0; t.credits += c; if (ms(r.created_at) >= cutoff30) t.credits30 += c;
      t.lastAt = maxDate(t.lastAt, r.created_at);
      siteAiTools.set(name, t);
    }
    const extUsage = extUsageByKey.get(bucket.key) || [];
    const extAiTools = new Map<string, { name: string; requests: number; requests30: number; days: number; lastDay: string | null; lastAt: string | null }>();
    for (const r of extUsage) {
      const feature = str(r.feature).toLowerCase() || "ai";
      const t = extAiTools.get(feature) || { name: EXT_AI_LABELS[feature] || feature, requests: 0, requests30: 0, days: 0, lastDay: null as string | null, lastAt: null as string | null };
      const n = Number(r.count) || 0; t.requests += n; t.days += 1;
      if (ms(`${str(r.day)}T23:59:59-03:00`) >= cutoff30) t.requests30 += n;
      if (!t.lastDay || str(r.day) > t.lastDay) t.lastDay = str(r.day);
      t.lastAt = maxDate(t.lastAt, r.updated_at);
      extAiTools.set(feature, t);
    }
    const siteAiList = [...siteAiTools.values()].sort((a, b) => b.requests - a.requests);
    const extAiList = [...extAiTools.values()].sort((a, b) => b.requests - a.requests);
    const usageBySurface = {
      site: {
        ...siteSurface,
        // Login no site = login do Supabase (a extensão entra pelo Google, não por aqui).
        lastLoginAt: maxDate(siteSurface.lastLoginAt, auth?.last_sign_in_at),
        ai: {
          requests: siteAi.length,
          ok: siteAi.filter((r) => r.ok).length,
          credits: siteAiList.reduce((n, t) => n + t.credits, 0),
          credits30: siteAiList.reduce((n, t) => n + t.credits30, 0),
          lastAt: maxDate(...siteAi.map((r) => r.created_at), ...[...bucket.ids].map((id) => lastAiByUser.get(id))),
          tools: siteAiList,
        },
        lastAt: null as string | null,
      },
      extension: {
        ...extSurface,
        installs: bucket.installs.length,
        lastSignalAt: maxDate(...bucket.installs.map((x) => x.last_seen)),
        ai: {
          requests: extAiList.reduce((n, t) => n + t.requests, 0),
          requests30: extAiList.reduce((n, t) => n + t.requests30, 0),
          lastDay: extAiList.map((t) => t.lastDay).filter(Boolean).sort().reverse()[0] || null,
          lastAt: maxDate(...extAiList.map((t) => t.lastAt)),
          tools: extAiList,
        },
        lastAt: null as string | null,
      },
      mainSurface: "none" as "site" | "extension" | "both" | "none",
    };
    usageBySurface.site.lastAt = maxDate(usageBySurface.site.lastActionAt, usageBySurface.site.lastOpenAt, usageBySurface.site.ai.lastAt, usageBySurface.site.lastLoginAt);
    usageBySurface.extension.lastAt = maxDate(usageBySurface.extension.lastActionAt, usageBySurface.extension.lastOpenAt, usageBySurface.extension.ai.lastAt, usageBySurface.extension.lastLoginAt);
    {
      const siteScore = usageBySurface.site.actions + usageBySurface.site.ai.requests;
      const extScore = usageBySurface.extension.actions + usageBySurface.extension.ai.requests;
      usageBySurface.mainSurface = !siteScore && !extScore ? "none"
        : siteScore && extScore && Math.min(siteScore, extScore) / Math.max(siteScore, extScore) >= 0.25 ? "both"
        : siteScore > extScore ? "site" : "extension";
    }
    const lastActionAt = maxDate(...actionEvents.map((x) => x.created_at));
    const lastOpenAt = maxDate(...openEvents.map((x) => x.created_at));
    // Última atividade da PESSOA: ação, abertura, login ou IA. A sincronização automática da
    // extensão (last_seen) não entra: ela roda sozinha com o Chrome aberto e inflava o "Ativo".
    const lastActivityAt = maxDate(lastResourceAt, lastLoginAt, lastAiAt);
    const lastPersonAt = maxDate(lastActionAt, lastLoginAt, lastAiAt);

    // Extensão: instalada e dando sinal, silenciosa (provável desinstalação) ou desinstalada.
    const uninstalledAt = maxDate(...bucket.installs.map((x) => uninstallByInstall.get(str(x.install_id))),
      ...events.filter((e) => str(e.event_name) === "extension_uninstalled").map((e) => e.created_at));
    const installsAlive = bucket.installs.filter((x) => {
      const gone = uninstallByInstall.get(str(x.install_id));
      return !gone || ms(x.last_seen) > ms(gone) + 60_000;
    });
    const aliveLastSeen = maxDate(...installsAlive.map((x) => x.last_seen));
    const extensionSilentDays = aliveLastSeen ? daysAgo(aliveLastSeen, now) : null;
    const extensionState: "none" | "active" | "silent" | "uninstalled" = !bucket.installs.length ? "none"
      : !installsAlive.length ? "uninstalled"
      : (extensionSilentDays ?? 999) > EXTENSION_SILENT_DAYS ? "silent" : "active";
    const usageSignal: "action" | "open" | "login" | "sync_only" | "none" =
      lastActionAt && daysAgo(lastActionAt, now)! <= 7 ? "action"
      : lastAiAt && daysAgo(lastAiAt, now)! <= 7 ? "action"
      : lastOpenAt && daysAgo(lastOpenAt, now)! <= 7 ? "open"
      : lastLoginAt && daysAgo(lastLoginAt, now)! <= 7 ? "login"
      : extensionState === "active" ? "sync_only" : "none";
    const firstLoginAt = minDate(auth?.created_at, ...loginEvents.map((x) => x.created_at));
    const daysSinceActivity = daysAgo(lastActivityAt, now);
    const legacyOnly = resourceEvents.length === 0;
    if (legacyOnly) accountsWithoutEvents++;
    if (legacyOnly && (authLastLogin || installLastSeen)) legacyAccounts++;

    const subscriptionEvents = events.filter((e) => /subscription_(created|activated)/i.test(str(e.event_name)));
    const stripeCandidates = [
      ...(stripeSubId && stripeById.get(stripeSubId) ? [stripeById.get(stripeSubId)!] : []),
      ...(str(row.stripe_customer_id) ? stripeByCustomer.get(str(row.stripe_customer_id)) || [] : []),
      ...[...bucket.emails].flatMap((e) => stripeByEmail.get(e) || []),
    ];
    // A assinatura do cadastro; senão a mais recente da pessoa.
    const stripeSub = (stripeSubId && stripeById.get(stripeSubId)) ||
      [...stripeCandidates].sort((a, b) => ms(b.startedAt) - ms(a.startedAt))[0] || null;
    const stripeFirstStart = minDate(...stripeCandidates.map((x) => x.startedAt));
    const subscribedAt = stripeSub?.startedAt || minDate(
      row.subscribed_at, row.subscription_started_at, stripeFirstStart,
      ...bucket.referrals.map((x) => x.created_at),
      ...bucket.sales.map((x) => x.created_at),
      ...subscriptionEvents.map((x) => x.created_at)
    );
    const canceledReferral = bucket.referrals.filter((x) => ["canceled", "cancelled", "inactive"].includes(str(x.status).toLowerCase()));
    const latestCancellation = [...bucket.cancellations].sort((a, b) => ms(b.created_at) - ms(a.created_at))[0] || null;
    const cancelEvent = [...events].filter((e) => /subscription_(canceled|cancelled)/i.test(str(e.event_name))).sort((a, b) => ms(b.created_at) - ms(a.created_at))[0] || null;
    const canceledAt = maxDate(
      row.canceled_at, row.cancelled_at, row.subscription_canceled_at,
      ...canceledReferral.map((x) => x.updated_at || x.created_at),
      ...bucket.cancellations.map((x) => x.completed_at), cancelEvent?.created_at
    );
    const cancelReason = str(row.cancel_reason || row.cancellation_reason || row.cancel_feedback || row.cancellation_feedback || latestCancellation?.reason || cancelEvent?.properties?.reason) || null;
    const cancelCode = str(row.cancel_code || row.cancellation_code) || null;
    const cancelComment = str(row.cancel_comment || row.cancellation_comment || latestCancellation?.feedback || latestCancellation?.improvement || cancelEvent?.properties?.comment) || null;
    const cancelLabel = cancelReason || (canceledReferral.length ? "Cancelamento registrado no histórico de afiliados" : null);
    // Cancelamento agendado: ainda tem acesso até o fim do período pago.
    const scheduledRequest = bucket.cancellations.find((x) => ["scheduled", "processing"].includes(str(x.status).toLowerCase()));
    const stripeLive = stripeSub && ["active", "trialing", "past_due"].includes(stripeSub.status);
    const cancelScheduled = currentSubscriber && Boolean((stripeLive && (stripeSub!.cancelAtPeriodEnd || stripeSub!.cancelAt)) || scheduledRequest);
    const accessUntil = cancelScheduled
      ? maxDate(stripeLive ? stripeSub!.cancelAt || stripeSub!.periodEnd : null, scheduledRequest?.period_end)
      : stripeLive ? stripeSub!.periodEnd : null;
    const cancelScheduledAt = cancelScheduled ? maxDate(stripeLive ? stripeSub!.canceledAt : null, scheduledRequest?.created_at, latestCancellation?.created_at) : null;

    // Conta como atividade o que a PESSOA faz: uso de recurso, abertura de módulo, login ou IA.
    // A sincronização automática da extensão fica de fora (aparece separada em "extension").
    const activityReference = lastActivityAt;
    const activityDays = daysAgo(activityReference, now);
    const hoursSinceActivity = activityReference ? Math.max(0, Math.floor((now - ms(activityReference)) / 3_600_000)) : null;
    let status: "new" | "active" | "at_risk" | "inactive" | "canceled";
    const statusReasons: string[] = [];
    if (isOwner) {
      status = "active";
      statusReasons.push("Conta Owner do TubeX; não é classificada pelo estado da assinatura Stripe.");
    } else if (formerSubscriber) {
      status = "canceled";
      statusReasons.push("Há evidência de assinatura anterior, mas não há assinatura válida no cadastro atual.");
    } else if (billingStatus === "past_due") {
      status = "at_risk";
      statusReasons.push("Pagamento pendente (past_due).");
    } else if (resourceEvents.length) {
      // Status representa recência de uso, não intenção de compra.
      // Uma conta com uso recente não deve aparecer "em risco" só por ter usado em um único dia.
      if ((hoursSinceActivity ?? Number.POSITIVE_INFINITY) <= 24 * 7) status = "active";
      else if ((hoursSinceActivity ?? Number.POSITIVE_INFINITY) <= 24 * 30) status = "at_risk";
      else status = "inactive";
    } else if (hoursSinceActivity !== null && hoursSinceActivity <= 24 * 7) {
      status = "active";
      statusReasons.push("Classificação baseada no último login ou uso da IA; ainda não há eventos de uso de módulos para esta conta.");
    } else if (hoursSinceActivity !== null && hoursSinceActivity <= 24 * 30) {
      status = "at_risk";
      statusReasons.push("Último acesso conhecido há mais de 7 e até 30 dias; não há telemetria histórica de módulos.");
    } else {
      status = "inactive";
      statusReasons.push("Sem eventos de uso ou acesso recente identificável.");
    }
    // Assinou há poucos dias e ainda não usou: é "Novo", não "Inativo".
    const subscribedMs = ms(subscribedAt);
    const daysSinceSubscribe = subscribedMs ? Math.floor((now - subscribedMs) / DAY) : null;
    if (currentSubscriber && !isOwner && daysSinceSubscribe !== null && daysSinceSubscribe <= NEW_SUBSCRIBER_DAYS &&
        (status === "inactive" || status === "at_risk") && !(lastActivityAt && ms(lastActivityAt) >= subscribedMs - 3_600_000)) {
      status = "new";
      statusReasons.length = 0;
      statusReasons.push(`Assinou ${daysSinceSubscribe === 0 ? "hoje" : `há ${daysSinceSubscribe} dia(s)`} e ainda não usou o TubeX.`);
    }
    // Aviso de telemetria só para quem já existia antes do Analytics (14/11/2026).
    const firstKnown = ms(minDate(row.created_at, auth?.created_at, subscribedAt));
    if (legacyOnly && firstKnown && firstKnown < TELEMETRY_START) statusReasons.push("Conta anterior à implantação da telemetria (14/11/2026): uso anterior a essa data não foi registrado.");
    // Sem login no site e sem extensão com este e-mail: a atividade pode estar em outro e-mail.
    if (!auth?.last_sign_in_at && !bucket.installs.length && !lastAiAt) {
      statusReasons.push(auth ? "Tem conta no site, mas nunca entrou com ela." : "Nunca entrou no site nem na extensão com este e-mail (o e-mail do pagamento). Se usa outro e-mail Google, o uso aparece em outra conta.");
    }
    for (const issue of accessIssues) statusReasons.unshift(`⚠ ${issueText(issue)}`);
    if (cancelScheduled) statusReasons.unshift(`Cancelamento agendado${accessUntil ? `: acesso até ${fmtBR(accessUntil)}` : ""}.`);
    if (lastActionAt) statusReasons.push(`Última ação real: ${fmtBR(lastActionAt)}.`);
    if (lastLoginAt) statusReasons.push(`Último login: ${fmtBR(lastLoginAt)}.`);
    if (lastAiAt) statusReasons.push(`Último uso da IA: ${fmtBR(lastAiAt)}.`);
    if (extensionState === "uninstalled") statusReasons.push(`Desinstalou a extensão em ${fmtBR(uninstalledAt)}.`);
    else if (extensionState === "silent") statusReasons.push(`Extensão sem sinal há ${extensionSilentDays} dias (provável desinstalação ou Chrome sem uso).`);
    else if (installLastSeen) statusReasons.push(`Extensão instalada, último sinal automático: ${fmtBR(installLastSeen)} (não é uso).`);
    if (lastOpenAt && (!lastActionAt || ms(lastOpenAt) > ms(lastActionAt))) statusReasons.push(`Última abertura de módulo: ${fmtBR(lastOpenAt)}.`);

    const activeDays = days.length || (activityDays !== null ? 1 : 0);
    const activeDays30 = days30.length || (legacyOnly && activityDays !== null && activityDays <= 30 ? 1 : 0);
    const actions30 = usage30.length;
    const totalActions = resourceEvents.length;
    const subscribeTime = ms(subscribedAt);
    const beforeEvents = subscribeTime ? resourceEvents.filter((e) => ms(e.created_at) < subscribeTime) : [];
    const beforeActiveDates = [...new Set(beforeEvents.map((e) => dayKey(e.created_at)).filter(Boolean))].sort();
    const beforeFirstUse = minDate(...beforeEvents.map((e) => e.created_at));
    const beforeLastUse = maxDate(...beforeEvents.map((e) => e.created_at));
    const beforeModules = new Map<string, number>();
    for (const e of beforeEvents) {
      const name = moduleLabel(str(e.module || e.event_name || "outro"));
      beforeModules.set(name, (beforeModules.get(name) || 0) + 1);
    }
    const factors: { label: string; points: number }[] = [];
    let propensity = 0;
    const addFactor = (label: string, points: number) => { propensity += points; factors.push({ label, points }); };
    // Intenção comercial só é calculada para contas sem assinatura válida.
    if (!currentSubscriber && !isOwner) {
      if (quotaEvents.length) addFactor(`Atingiu limites ${quotaEvents.length} vez(es)`, Math.min(35, quotaEvents.length >= 3 ? 35 : 25));
      if (checkoutEvents.length) addFactor("Iniciou checkout", 25);
      if (upgradeEvents.length) addFactor("Clicou em upgrade/assinar", 15);
      if (days30.length >= 10) addFactor("Ativo em 10 ou mais dias no mês", 20);
      else if (days30.length >= 5) addFactor("Ativo em 5 a 9 dias no mês", 15);
      else if (days30.length >= 2) addFactor("Ativo em 2 a 4 dias no mês", 10);
      else if (days30.length === 1 && activityDays !== null && activityDays <= 7) addFactor("Usou o produto recentemente", 6);
      if (actions30 >= 1000) addFactor("Uso muito alto: 1.000+ ações no mês", 25);
      else if (actions30 >= 300) addFactor("Uso alto: 300+ ações no mês", 20);
      else if (actions30 >= 100) addFactor("Uso recorrente: 100+ ações no mês", 15);
      else if (actions30 >= 30) addFactor("30+ ações no mês", 10);
      if (activityDays !== null && activityDays <= 1) addFactor("Atividade nas últimas 24 horas", 20);
      else if (activityDays !== null && activityDays <= 7 && !usage7.length) addFactor("Atividade na última semana", 10);
      if (formerSubscriber) addFactor("Já foi assinante", 5);
      if (activityDays !== null && activityDays > 30) addFactor("Sem uso há mais de 30 dias", -20);
    }
    propensity = Math.max(0, Math.min(100, propensity));
    const propensityTier = currentSubscriber || isOwner ? null : propensity >= 50 ? "hot" : propensity >= 25 ? "warm" : "cold";

    const loginCount = loginEvents.length;
    const account = {
      id: str(row.id || auth?.id || email),
      name: displayName(row, auth),
      email,
      plan,
      billingStatus,
      status,
      statusReasons,
      isSubscriber,
      isOwner,
      currentSubscriber,
      formerSubscriber,
      linkedEmails: bucket.emails.size || 1,
      createdAt: iso(row.created_at || auth?.created_at),
      subscribedAt,
      canceledAt,
      cancellationRequestedAt: latestCancellation ? iso(latestCancellation.created_at) : null,
      cancellationStatus: latestCancellation ? str(latestCancellation.status) || null : null,
      cancelReason,
      cancelCode,
      cancelLabel,
      cancelComment,
      cancelScheduled,
      cancelScheduledAt,
      accessUntil,
      stripeStatus: stripeSub?.status || null,
      subscriberSource: stripeReady ? rec?.source || null : rowCurrent ? "cadastro" : null,
      accessIssues,
      subscriptionSource: stripeSub?.startedAt ? "stripe" : subscribedAt ? "cadastro" : null,
      lastActionAt,
      lastOpenAt,
      lastPersonAt,
      usageSignal,
      usageBySurface,
      extension: {
        state: extensionState,
        installs: bucket.installs.length,
        lastSeen: installLastSeen,
        silentDays: extensionSilentDays,
        uninstalledAt,
        version: [...bucket.installs].sort((a, b) => ms(b.last_seen) - ms(a.last_seen))[0]?.extension_version || null,
      },
      actions30Real: actionEvents.filter((e) => ms(e.created_at) >= cutoff30).length,
      quotaHits: quotaEvents.length,
      quotaHits30: quotaEvents.filter((e) => ms(e.created_at) >= cutoff30).length,
      lastQuotaAt: maxDate(...quotaEvents.map((e) => e.created_at)),
      quotaFeatures: [...quotaMap.entries()].map(([name, count]) => ({ name: moduleLabel(name), count })).sort((a, b) => b.count - a.count),
      upgradeClicks: upgradeEvents.length,
      checkoutStarts: checkoutEvents.length,
      paymentFailures,
      propensity,
      propensityTier,
      propensityFactors: factors,
      subscribeDrivers: { quotaHitsBefore: beforeEvents.filter((e) => /quota|limit_reached|limit_hit|usage_limit/i.test(str(e.event_name))).length, actionsBefore: beforeEvents.length, activeDaysBefore: beforeActiveDates.length, firstUseAt: beforeFirstUse, lastUseAt: beforeLastUse, daysFromSignupToSubscribe: row.created_at && subscribedAt ? Math.max(0, Math.floor((subscribeTime - ms(row.created_at)) / DAY)) : null, topModules: [...beforeModules.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 5) },
      daysSinceActivity,
      hoursSinceActivity,
      firstLoginAt,
      lastLoginAt,
      lastActivityAt,
      lastResource: latestResourceEvent
        ? moduleLabel(str(latestResourceEvent.module || latestResourceEvent.event_name || "outro"))
        : lastLoginAt ? "Login no TubeX" : null,
      loginCount,
      returned: sessions.length > 1,
      returnCount: Math.max(0, sessions.length - 1),
      activeDays,
      activeDays30,
      searchCount: resourceEvents.filter((e) => /search|keyword|seo|analysis|analyze/i.test(`${e.event_name} ${e.module}`)).length,
      totalActions,
      actions30,
      highUse: actions30 >= 30,
      modules,
      usageTimeline: [...resourceEvents].sort((a, b) => ms(b.created_at) - ms(a.created_at)).slice(0, 200).map((event) => ({
        at: str(event.created_at),
        eventName: str(event.event_name),
        label: eventLabel(str(event.event_name)),
        module: moduleLabel(str(event.module || event.event_name || "outro")),
        surface: eventSurface(event),
        sessionId: str(event.session_id) || null,
      })),
      sessions: sessions.slice(0, 30),
      paymentJourney: paymentEvents,
      _hasResourceEvents: resourceEvents.length > 0,
      _nameKey: nameKey(
        row.name || row.full_name || auth?.user_metadata?.full_name || auth?.user_metadata?.name ||
        bucket.installs.find((x) => x.name)?.name || bucket.sales.find((x) => x.customer_name)?.customer_name ||
        bucket.referrals.find((x) => x.referred_name)?.referred_name,
      ),
      emails: [...bucket.emails].map((e) => ({ email: e, via: e === email ? "principal" : "mesma conta" })),
      probableLinks: [] as any[],
    };
    accounts.push(account);
  }

  // Vínculo provável pelo nome completo (ex.: pagou com um e-mail e usa com outro).
  // Não mescla as contas: só usa a atividade da outra conta quando ela é mais recente e
  // mostra de onde veio. Nomes comuns demais (mais de 3 contas iguais) não são ligados.
  const byName = new Map<string, any[]>();
  for (const account of accounts as any[]) {
    if (!account._nameKey) continue;
    byName.set(account._nameKey, [...(byName.get(account._nameKey) || []), account]);
  }
  const usedRecently = (a: any) => (a.lastActivityAt && now - ms(a.lastActivityAt) <= 30 * DAY) || a.extension?.state === "active";
  for (const group of byName.values()) {
    if (group.length < 2 || group.length > 3) continue;
    for (const account of group) {
      const others = group.filter((x: any) => x !== account);
      account.probableLinks = others.map((o: any) => ({
        email: o.email, name: o.name, plan: o.plan, currentSubscriber: o.currentSubscriber,
        lastActivityAt: o.lastActivityAt, lastActionAt: o.lastActionAt, actions30: o.actions30,
        extension: o.extension?.state || "none", used: Boolean(usedRecently(o)), via: "mesmo nome (provável)",
      }));
      account.emails = account.emails.map((e: any) => ({ ...e, used: Boolean(usedRecently(account)) }));
      // A conta vinculada tem uso mais recente: é ela que mostra se a pessoa está usando.
      const best = [...others].sort((a: any, b: any) => ms(b.lastActivityAt) - ms(a.lastActivityAt))[0];
      if (!account.isOwner && best?.lastActivityAt && ms(best.lastActivityAt) > (ms(account.lastActivityAt) || 0)) {
        const hours = Math.max(0, Math.floor((now - ms(best.lastActivityAt)) / 3_600_000));
        account.activityVia = best.email;
        account.lastActivityAt = best.lastActivityAt;
        account.hoursSinceActivity = hours;
        account.daysSinceActivity = Math.floor(hours / 24);
        account.lastResource = best.lastResource ? `${best.lastResource} (via ${best.email})` : `via ${best.email}`;
        if (account.actions30 === 0) { account.actions30 = best.actions30; account.activeDays30 = best.activeDays30; account.totalActions = best.totalActions; }
        if (best.usageSignal && (!account.usageSignal || account.usageSignal === "none")) account.usageSignal = best.usageSignal;
        if (account.extension?.state === "none" && best.extension?.state !== "none") account.extension = best.extension;
        if (account.status !== "canceled" && account.status !== "new") {
          account.status = hours <= 24 * 7 ? "active" : hours <= 24 * 30 ? "at_risk" : "inactive";
        } else if (account.status === "new" && hours <= 24 * 7) account.status = "active";
        account.statusReasons = [
          `Uso provável pela conta ${best.email} (mesmo nome completo): última atividade ${fmtBR(best.lastActivityAt)}.`,
          ...account.statusReasons.filter((r: string) => !/^Nunca entrou|^Assinou .* ainda não usou|^Sem eventos de uso/.test(r)),
        ];
      }
    }
  }
  for (const account of accounts as any[]) {
    if (!account.emails[0]?.hasOwnProperty("used")) account.emails = account.emails.map((e: any) => ({ ...e, used: Boolean(usedRecently(account)) }));
    delete account._nameKey;
  }

  const selectedAccounts = accounts.filter((account: any) =>
    segment === "free" ? !account.currentSubscriber && !account.isOwner : account.isSubscriber
  ).sort((a: any, b: any) => (ms(b.lastActivityAt) || 0) - (ms(a.lastActivityAt) || 0));

  return NextResponse.json({
    segment,
    accounts: selectedAccounts,
    meta: {
      totalUsers: accounts.length,
      totalCurrentSubscribers: accounts.filter((x: any) => x.currentSubscriber).length,
      totalFormerSubscribers: accounts.filter((x: any) => x.formerSubscriber).length,
      legacyAccounts,
      accountsWithoutEvents,
      usersTableRows: userRows.length,
      authUsers: authUsers.length,
      productEvents: eventRows.length,
      productEventWindowDays: 180,
      productEventsTruncated: eventResult.truncated,
      installations: installations.length,
      stripeSubscriptions: stripeSubs.length,
      stripeReconcile: stripeReady ? reconcile.summary : { ...reconcile.summary, issues: [], note: "Stripe não respondeu por completo; contagem usa só o cadastro." },
      uninstallTracking: uninstallRows.length > 0,
      generatedAt: new Date(now).toISOString(),
      note: "Contas antigas são recuperadas de users/Auth e históricos de cobrança. Uso por módulo só pode ser detalhado a partir da implantação de tubex_events.",
    },
  }, { headers: { "Cache-Control": "no-store" } });
}


// Relatório pesado: reaproveita o resultado por alguns minutos (botão Atualizar manda ?fresh=1).
export async function GET(request: Request) {
  return cachedOwnerReport("behavior", request, 5 * 60_000, buildReport, async (r: Request) => Boolean(await getOwner(r)));
}
