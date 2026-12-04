import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { ownerFromBearer } from "@/lib/tubex-route-cache";
import { fetchAllPages } from "@/lib/tubex-paged";
import Stripe from "stripe";
import { resolveAccountPlan } from "@/lib/tubex-plan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * Busca de uma pessoa (assinante ou free) por nome ou e-mail, só para o owner.
 *
 * GET ?q=texto            → até 12 contas que batem com o nome/e-mail (site, Auth e extensão).
 * GET ?email=x&id=uuid    → atividade completa daquela pessoa.
 *
 * Diferente dos relatórios de Assinantes/Uso, aqui NÃO usamos o recorte dos 20 mil eventos
 * recentes: os eventos são lidos direto por user_id / install_id da pessoa (com índice),
 * paginados de 1.000 em 1.000 por causa do limite do Supabase.
 */

const DAY = 86_400_000;
const TZ = "America/Sao_Paulo";
const PAID_PLANS = new Set(["start", "member", "pro", "expert", "legend", "corporate"]);
const VALID_STATUSES = new Set(["active", "approved", "trialing", "past_due"]);
const OWNER_EMAILS = new Set([
  "gabrielbzago@gmail.com",
  ...String(process.env.OWNER_EMAILS || "").split(","),
  process.env.OWNER_EMAIL || "",
  process.env.NEXT_PUBLIC_OWNER_EMAIL || "",
].map((v) => v.trim().toLowerCase()).filter(Boolean));
// Ruído técnico: não é uso. Mesmo filtro do relatório de comportamento.
const NOISE = "(api_request_succeeded,heartbeat,sync,sync_success,session_started)";
const NON_USAGE = new Set(["login_success", "login_started", "login_failed", "logout", "extension_installed", "extension_updated", "extension_started", "extension_uninstalled", "subscription_activated", "subscription_cancelled", "subscription_expired", "checkout_started", "pricing_viewed", "upgrade_clicked", "upgrade_prompt_viewed", "upgrade_prompt_clicked", "quota_warning", "quota_exhausted", "api_error", "module_closed", "welcome_opened", "welcome_skipped", "welcome_completed"]);
const MAX_EVENTS = 12_000;
// Aberturas e eventos automáticos: não provam uso de um recurso.
const PASSIVE = new Set(["module_opened", "module_closed", "extension_started", "extension_updated", "youtube_opened", "summary_viewed",
  "welcome_opened", "welcome_skipped", "welcome_completed", "creator_workspace_opened", "chat_opened", "ai_chat_opened", "upgrade_prompt_viewed", "pricing_viewed"]);

const str = (v: any) => String(v ?? "").trim();
const lower = (v: any) => str(v).toLowerCase();
const ms = (v: any) => { const n = Date.parse(str(v)); return Number.isFinite(n) ? n : 0; };
const iso = (v: any) => ms(v) ? new Date(ms(v)).toISOString() : null;
const maxDate = (...values: any[]) => values.map(iso).filter(Boolean).sort((a, b) => ms(b) - ms(a))[0] || null;
const minDate = (...values: any[]) => values.map(iso).filter(Boolean).sort((a, b) => ms(a) - ms(b))[0] || null;
const dayKey = (value: any) => ms(value)
  ? new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms(value)))
  : "";
const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
// O texto vai dentro de um filtro .or() do PostgREST: tira o que quebra a sintaxe.
const safeTerm = (v: string) => v.replace(/[,()*%\\"'`:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
const json = (body: any, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

function normalizePlan(value: any) {
  const plan = lower(value || "free");
  if (plan === "basic" || plan === "starter") return "start";
  if (plan === "legend" || plan === "corporate") return "expert";
  return plan || "free";
}

type Kind = "owner" | "subscriber" | "former" | "free";
function classify(email: string, rows: any[], hasSalesHistory = false): { kind: Kind; plan: string; status: string } {
  const row = rows.find((r) => normalizePlan(r.plan) !== "free") || rows[0] || {};
  const plan = normalizePlan(row.plan);
  const status = lower(row.status);
  const isOwner = OWNER_EMAILS.has(email) || plan === "owner" || row.is_owner === true || row.is_admin === true ||
    [row.role, row.user_role, row.account_role].some((v) => ["owner", "admin", "administrator"].includes(lower(v)));
  if (isOwner) return { kind: "owner", plan: "owner", status };
  const current = PAID_PLANS.has(plan) && (VALID_STATUSES.has(status) || (!status && Boolean(str(row.stripe_subscription_id))));
  if (current) return { kind: "subscriber", plan, status };
  const former = Boolean(str(row.stripe_subscription_id)) || hasSalesHistory ||
    (PAID_PLANS.has(plan) && ["canceled", "cancelled", "inactive", "expired"].includes(status));
  return { kind: former ? "former" : "free", plan: former ? plan : "free", status };
}

// Lista do Supabase Auth guardada por alguns minutos (a busca é digitada letra a letra).
type AuthLite = { id: string; email: string | null; name: string | null; avatar: string | null; created_at: string | null; last_sign_in_at: string | null; provider: string | null };
let authCache: { at: number; users: AuthLite[] } | null = null;
let authPending: Promise<AuthLite[]> | null = null;
async function authUsers(): Promise<AuthLite[]> {
  if (authCache && Date.now() - authCache.at < 3 * 60_000) return authCache.users;
  if (authPending) return authPending;
  authPending = (async () => {
    const out: AuthLite[] = [];
    for (let page = 1; page <= 30; page++) {
      const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) { console.warn("[admin user-search] auth:", error.message); break; }
      const batch = data?.users || [];
      for (const u of batch) {
        const meta: any = u.user_metadata || {};
        out.push({
          id: u.id, email: u.email ? u.email.toLowerCase() : null,
          name: meta.full_name || meta.name || meta.display_name || null,
          avatar: meta.avatar_url || meta.picture || null,
          created_at: u.created_at || null, last_sign_in_at: (u as any).last_sign_in_at || null,
          provider: (u.app_metadata as any)?.provider || null,
        });
      }
      if (batch.length < 1000) break;
    }
    authCache = { at: Date.now(), users: out };
    return out;
  })().finally(() => { authPending = null; });
  return authPending;
}

const fold = (v: string) => v.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

async function search(qRaw: string) {
  const q = safeTerm(qRaw);
  if (q.length < 2) return json({ results: [] });
  const like = `%${q}%`;
  const [usersRes, installRes, auth] = await Promise.all([
    supabaseAdmin.from("users").select("*").or(`email.ilike.${like},name.ilike.${like}`).limit(40)
      .then((r) => r.error ? supabaseAdmin.from("users").select("*").ilike("email", like).limit(40) : r),
    supabaseAdmin.from("tubex_installations").select("install_id,email,name,picture,user_id,last_seen").or(`email.ilike.${like},name.ilike.${like}`).order("last_seen", { ascending: false }).limit(40),
    authUsers().catch(() => [] as AuthLite[]),
  ]);
  const needle = fold(q);
  const authHits = auth.filter((u) => fold(`${u.email || ""} ${u.name || ""}`).includes(needle)).slice(0, 40);
  const authById = new Map(auth.map((u) => [u.id, u]));
  const authByEmail = new Map(auth.filter((u) => u.email).map((u) => [u.email as string, u]));

  type Hit = { email: string; id: string | null; name: string | null; avatar: string | null; rows: any[]; site: boolean; extension: boolean; lastSeen: string | null; createdAt: string | null };
  const hits = new Map<string, Hit>();
  const idToKey = new Map<string, string>();
  const add = (emailValue: any, idValue: any, patch: Partial<Hit> & { row?: any }) => {
    const email = lower(emailValue);
    const id = str(idValue) || null;
    const key = (id && idToKey.get(id)) || (email ? `e:${email}` : id ? `i:${id}` : "");
    if (!key) return;
    const hit = hits.get(key) || { email, id, name: null, avatar: null, rows: [], site: false, extension: false, lastSeen: null, createdAt: null };
    if (!hit.email && email) hit.email = email;
    if (!hit.id && id) hit.id = id;
    if (id) idToKey.set(id, key);
    if (!hit.name && patch.name) hit.name = patch.name;
    if (!hit.avatar && patch.avatar) hit.avatar = patch.avatar;
    if (patch.row) hit.rows.push(patch.row);
    if (patch.site) hit.site = true;
    if (patch.extension) hit.extension = true;
    hit.lastSeen = maxDate(hit.lastSeen, patch.lastSeen);
    hit.createdAt = minDate(hit.createdAt, patch.createdAt);
    hits.set(key, hit);
  };
  for (const u of authHits) add(u.email, u.id, { name: u.name, avatar: u.avatar, site: true, lastSeen: u.last_sign_in_at, createdAt: u.created_at });
  for (const row of usersRes.data || []) {
    const a = authById.get(str(row.id)) || authByEmail.get(lower(row.email));
    add(row.email || a?.email, row.id || a?.id, { row, name: row.name || row.full_name || a?.name, avatar: a?.avatar, site: true, lastSeen: a?.last_sign_in_at, createdAt: row.created_at || a?.created_at });
  }
  for (const inst of installRes.data || []) {
    const a = (inst.user_id && authById.get(str(inst.user_id))) || authByEmail.get(lower(inst.email));
    add(a?.email || inst.email, inst.user_id || a?.id, { name: inst.name || a?.name, avatar: inst.picture || a?.avatar, extension: true, site: Boolean(a), lastSeen: inst.last_seen });
  }
  // Linhas de users que ainda não vieram (conta achada pelo Auth ou pela extensão).
  const missing = [...hits.values()].filter((h) => !h.rows.length && h.id && isUuid(h.id)).map((h) => h.id as string).slice(0, 40);
  if (missing.length) {
    const { data } = await supabaseAdmin.from("users").select("*").in("id", missing);
    for (const row of data || []) { const key = idToKey.get(str(row.id)); if (key) hits.get(key)?.rows.push(row); }
  }

  const results = [...hits.values()].map((h) => {
    const c = classify(h.email, h.rows);
    const label = fold(`${h.name || ""} ${h.email}`);
    // Começa com o termo > contém; depois quem usou por último.
    const rank = fold(h.email).startsWith(needle) || fold(h.name || "").startsWith(needle) ? 0 : label.includes(needle) ? 1 : 2;
    return { key: h.email || h.id, email: h.email || null, id: h.id, name: h.name || (h.email ? h.email.split("@")[0] : "Sem nome"), avatar: h.avatar, kind: c.kind, plan: c.plan, site: h.site, extension: h.extension, lastSeen: h.lastSeen, createdAt: h.createdAt, rank };
  }).sort((a, b) => a.rank - b.rank || ms(b.lastSeen) - ms(a.lastSeen)).slice(0, 12).map(({ rank, ...rest }) => rest);
  return json({ results });
}

const GENERIC_NAMES = new Set(["sem nome", "cliente", "usuario", "user", "teste", "test", "admin"]);
/** Nome completo normalizado (sem acento, minúsculo). Só nomes com 2+ palavras servem para ligar contas. */
function nameKey(value: any) {
  const raw = str(value);
  if (!raw || raw.includes("@")) return "";
  const key = fold(raw).replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (GENERIC_NAMES.has(key) || key.split(" ").filter((w) => w.length >= 2).length < 2) return "";
  return key;
}

function moduleLabel(value: string) {
  const labels: Record<string, string> = {
    seo_explorer: "SEO Explorer", seo_search: "SEO de Pesquisa", youtube_analytics: "Analytics do YouTube",
    intelligence_center: "Otimizar vídeos", achievements: "Conquistas", affiliate: "Afiliados",
    account: "Conta e assinatura", support: "Suporte", research: "Pesquisa", dashboard: "Dashboard",
    creator_workspace: "Área do Criador", billing: "Planos e pagamentos", keyword: "Palavras-chave",
    keyword_explorer: "Keyword Explorer", analytics: "Analytics", ai: "Inteligência Artificial", ai_chat: "TubeX AI Chat", chat: "TubeX AI Chat",
    video_editor: "Editor de vídeo", title_ai: "Gerador de títulos", thumbnail_ai: "Gerador de thumbnails",
    tags_editor: "Editor de tags", description_ai: "Gerador de descrição", auth: "Login", installation: "Extensão",
  };
  return labels[value] || value.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
function eventLabel(name: string) {
  const labels: Record<string, string> = {
    extension_installed: "Instalou a extensão", extension_updated: "Extensão atualizada", extension_started: "Abriu a extensão",
    extension_uninstalled: "Desinstalou a extensão", welcome_opened: "Abriu as boas-vindas", welcome_completed: "Concluiu as boas-vindas",
    youtube_opened: "Abriu o YouTube", login_started: "Começou o login", login_success: "Entrou na conta", login_failed: "Falha no login",
    module_opened: "Abriu módulo", module_closed: "Fechou módulo", search_submitted: "Pesquisou", search_performed: "Pesquisou",
    analysis_completed: "Análise concluída", ai_generation_completed: "Gerou com IA", competitor_analysis: "Analisou concorrente",
    competitor_analysis_started: "Começou análise de concorrente", competitor_analysis_failed: "Falha na análise de concorrente",
    pricing_viewed: "Viu os planos", upgrade_clicked: "Clicou em assinar", checkout_started: "Abriu o checkout",
    subscription_activated: "Assinatura ativada", subscription_cancelled: "Assinatura cancelada", subscription_expired: "Assinatura expirou",
    quota_warning: "Perto do limite", quota_exhausted: "Bateu o limite", upgrade_prompt_viewed: "Viu aviso de upgrade",
    upgrade_prompt_clicked: "Clicou no aviso de upgrade", ui_action: "Ação na interface", api_error: "Erro na API",
    search_failed: "Pesquisa falhou", analysis_failed: "Análise falhou", welcome_skipped: "Pulou as boas-vindas",
    extension_action: "Ação na extensão", trend_search_completed: "Pesquisou tendências", trend_search_failed: "Falha em tendências",
    summary_viewed: "Viu resumo", creator_workspace_opened: "Abriu a Área do Criador",
    chat_opened: "Abriu o Chat", ai_chat_opened: "Abriu o Chat", chat_message_sent: "Mandou mensagem no Chat",
    ai_chat_message_sent: "Mandou mensagem no Chat", ai_message_sent: "Mandou mensagem no Chat",
    chat_response_received: "Recebeu resposta da IA", ai_response_received: "Recebeu resposta da IA", thumbnail_generated: "Gerou thumbnail",
  };
  return labels[name] || name.replace(/[_-]+/g, " ");
}
function surface(event: any): "site" | "extension" | "unknown" {
  const source = lower(event?.properties?.source);
  if (/extension|chrome|tubex_extension/.test(source)) return "extension";
  if (/web|site|dashboard/.test(source) || str(event?.install_id).startsWith("web-")) return "site";
  return event?.install_id ? "extension" : "unknown";
}

/**
 * Eventos de uma pessoa, um valor por vez (eq usa o índice user_id/install_id).
 * Antes era um único `in(...)` ordenado por data: o banco podia varrer a tabela inteira pelo
 * índice de data e estourar o tempo, e o painel mostrava zero eventos sem avisar.
 * Se a consulta ordenada falhar, tenta sem ordem (ordenamos aqui).
 */
async function pagedEvents(column: "user_id" | "install_id", values: string[]) {
  const list = [...new Set(values.filter(Boolean))].slice(0, 40);
  if (!list.length) return { rows: [] as any[], truncated: false, error: null as string | null };
  const cols = "id,user_id,install_id,session_id,event_name,module,properties,created_at";
  const perValue = Math.max(1000, Math.floor(MAX_EVENTS / list.length));
  const one = async (value: string) => {
    const base = () => (supabaseAdmin as any).from("tubex_events").select(cols).eq(column, value).not("event_name", "in", NOISE);
    let result = await fetchAllPages((from, to) => base().order("created_at", { ascending: false }).range(from, to), { maxRows: perValue, timeBudgetMs: 12_000 });
    if (result.error) {
      console.warn(`[admin user-search] events ${column} ordenado:`, result.error);
      result = await fetchAllPages((from, to) => base().range(from, to), { maxRows: perValue, timeBudgetMs: 10_000 });
    }
    if (result.error) console.warn(`[admin user-search] events ${column}:`, result.error);
    return result;
  };
  const results: Awaited<ReturnType<typeof one>>[] = [];
  for (let i = 0; i < list.length; i += 6) results.push(...await Promise.all(list.slice(i, i + 6).map(one)));
  return {
    rows: results.flatMap((r) => r.rows),
    truncated: results.some((r) => r.truncated),
    error: results.find((r) => r.error)?.error || null,
  };
}

async function stripeSubscription(row: any) {
  const key = process.env.STRIPE_SECRET_KEY;
  const subId = str(row?.stripe_subscription_id);
  const customer = str(row?.stripe_customer_id);
  if (!key || (!subId && !customer)) return null;
  const toIso = (sec: any) => Number(sec) > 0 ? new Date(Number(sec) * 1000).toISOString() : null;
  try {
    const stripe = new Stripe(key);
    let sub: any = null;
    if (subId) sub = await stripe.subscriptions.retrieve(subId).catch(() => null);
    if (!sub && customer) sub = (await stripe.subscriptions.list({ customer, status: "all", limit: 5 })).data?.[0] || null;
    if (!sub) return null;
    const item: any = sub.items?.data?.[0] || {};
    const live = ["active", "trialing", "past_due"].includes(String(sub.status));
    const periodEnd = toIso(item.current_period_end || sub.current_period_end);
    const cancelScheduled = live && Boolean(sub.cancel_at_period_end || sub.cancel_at);
    return {
      status: String(sub.status), startedAt: toIso(sub.start_date || sub.created), periodEnd,
      cancelScheduled, accessUntil: cancelScheduled ? toIso(sub.cancel_at) || periodEnd : live ? periodEnd : null,
      canceledAt: toIso(sub.canceled_at), endedAt: toIso(sub.ended_at),
      amount: Number(item.price?.unit_amount || 0) / 100 || null, interval: item.price?.recurring?.interval || null,
    };
  } catch (error: any) {
    console.warn("[admin user-search] stripe:", error?.message || error);
    return null;
  }
}

async function safeRows(query: PromiseLike<{ data: any[] | null; error: any }>) {
  try { const { data, error } = await query; if (error) return []; return data || []; } catch { return []; }
}

async function detail(emailRaw: string, idRaw: string) {
  const startEmail = isEmail(lower(emailRaw)) ? lower(emailRaw) : "";
  const startId = isUuid(str(idRaw)) ? str(idRaw) : "";
  if (!startEmail && !startId) return json({ error: "Informe um e-mail ou id válido." }, 400);

  const auth = await authUsers().catch(() => [] as AuthLite[]);
  const emails = new Set<string>(startEmail ? [startEmail] : []);
  const ids = new Set<string>(startId ? [startId] : []);
  for (const u of auth) {
    if ((startEmail && u.email === startEmail) || (startId && u.id === startId)) { ids.add(u.id); if (u.email) emails.add(u.email); }
  }

  // users: por id e por e-mail (um usuário pode ter linhas duplicadas).
  const emailList = () => [...emails].slice(0, 20);
  const idList = () => [...ids].slice(0, 20);
  const userRows = [
    ...(idList().length ? await safeRows(supabaseAdmin.from("users").select("*").in("id", idList())) : []),
    ...(emailList().length ? await safeRows(supabaseAdmin.from("users").select("*").in("email", emailList())) : []),
  ];
  for (const r of userRows) { if (isUuid(str(r.id))) ids.add(str(r.id)); if (r.email) emails.add(lower(r.email)); }

  // Extensão: instalações do mesmo e-mail Google ou vinculadas à conta do site.
  const installs = [
    ...(emailList().length ? await safeRows(supabaseAdmin.from("tubex_installations").select("install_id,email,name,picture,user_id,extension_version,first_seen,last_seen")
      .or(emailList().map((e) => `email.ilike."${e.replace(/["\\%_,()]/g, "")}"`).join(","))) : []),
    ...(idList().length ? await safeRows(supabaseAdmin.from("tubex_installations").select("install_id,email,name,picture,user_id,extension_version,first_seen,last_seen").in("user_id", idList())) : []),
  ];
  const installMap = new Map<string, any>();
  for (const i of installs) { installMap.set(str(i.install_id), i); if (i.email) emails.add(lower(i.email)); if (isUuid(str(i.user_id))) ids.add(str(i.user_id)); }
  for (const u of auth) if (u.email && emails.has(u.email)) ids.add(u.id);
  const ownEmails = new Set(emails);
  const ownIds = new Set(ids);

  // Contas prováveis pelo NOME COMPLETO (ex.: pagou com yahoo e usa com Gmail). Só liga quando o
  // nome tem 2+ palavras e aparece em no máximo 2 outras contas; mostra como "provável".
  const linkVia = new Map<string, string>();
  const personName = str(userRows.find((r) => r.name || r.full_name)?.name || userRows.find((r) => r.full_name)?.full_name ||
    auth.find((u) => ids.has(u.id) && u.name)?.name || [...installMap.values()].find((i) => i.name)?.name);
  const key = nameKey(personName);
  if (key) {
    const words = key.split(" ");
    const like = `%${words[0]}%${words[words.length - 1]}%`;
    const [nameUsers, nameInstalls] = await Promise.all([
      safeRows(supabaseAdmin.from("users").select("id,email,name").ilike("name", like).limit(30)),
      safeRows(supabaseAdmin.from("tubex_installations").select("install_id,email,name,picture,user_id,extension_version,first_seen,last_seen").ilike("name", like).limit(30)),
    ]);
    const found = new Map<string, { ids: Set<string>; installs: any[] }>();
    const addFound = (email: any, id: any, install?: any) => {
      const e = lower(email);
      if (!e || ownEmails.has(e)) return;
      const f = found.get(e) || { ids: new Set<string>(), installs: [] };
      if (isUuid(str(id))) f.ids.add(str(id));
      if (install) f.installs.push(install);
      found.set(e, f);
    };
    for (const u of auth) if (u.name && nameKey(u.name) === key && !ownIds.has(u.id)) addFound(u.email, u.id);
    for (const r of nameUsers) if (nameKey(r.name) === key && !ownIds.has(str(r.id))) addFound(r.email, r.id);
    for (const i of nameInstalls) if (nameKey(i.name) === key && !installMap.has(str(i.install_id))) addFound(i.email, i.user_id, i);
    if (found.size >= 1 && found.size <= 2) {
      for (const [e, f] of found) {
        emails.add(e);
        linkVia.set(e, "mesmo nome (provável)");
        for (const id of f.ids) ids.add(id);
        for (const u of auth) if (u.email === e) ids.add(u.id);
        for (const i of f.installs) installMap.set(str(i.install_id), i);
      }
      const extra = await safeRows(supabaseAdmin.from("tubex_installations").select("install_id,email,name,picture,user_id,extension_version,first_seen,last_seen")
        .or([...found.keys()].map((e) => `email.ilike."${e.replace(/["\\%_,()]/g, "")}"`).join(",")));
      for (const i of extra) installMap.set(str(i.install_id), i);
    }
  }
  // Em produção tubex_events.install_id é uuid: um valor "web-<id>" derruba a consulta inteira.
  // Eventos do site já chegam pela consulta por user_id.
  const installIds = [...installMap.keys()].filter(isUuid);

  const [byUser, byInstall, aiLog, aiCredits, cancellations, sales] = await Promise.all([
    pagedEvents("user_id", idList()),
    pagedEvents("install_id", installIds),
    idList().length ? safeRows(supabaseAdmin.from("tubex_ai_chat_log").select("kind,ok,code,mode,credits,created_at").in("user_id", idList()).order("created_at", { ascending: false }).limit(1000)) : Promise.resolve([]),
    idList().length ? safeRows(supabaseAdmin.from("tubex_ai_credit_usage").select("*").in("user_id", idList()).limit(200)) : Promise.resolve([]),
    safeRows(supabaseAdmin.from("cancellation_requests").select("id,user_id,account_email,reason,feedback,status,created_at,completed_at,period_end")
      .or([
        ownIds.size ? `user_id.in.(${[...ownIds].slice(0, 20).join(",")})` : "",
        ownEmails.size ? `account_email.in.(${[...ownEmails].slice(0, 20).map((e) => `"${e.replace(/["\\]/g, "")}"`).join(",")})` : "",
      ].filter(Boolean).join(",")).order("created_at", { ascending: false }).limit(50)),
    ownEmails.size ? safeRows(supabaseAdmin.from("affiliate_sales").select("plan,status,last_payment_date,created_at").in("customer_email", [...ownEmails].slice(0, 20)).limit(50)) : Promise.resolve([]),
  ]);

  const seen = new Set<string>();
  const events = [...byUser.rows, ...byInstall.rows].filter((e) => {
    const k = str(e.id) || `${e.created_at}|${e.event_name}|${e.install_id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => ms(b.created_at) - ms(a.created_at));

  const now = Date.now();
  const authRows = auth.filter((u) => ownIds.has(u.id) || (u.email && ownEmails.has(u.email)));
  // De qual e-mail veio cada evento (para mostrar "em uso" / "sem uso" por e-mail).
  const emailById = new Map<string, string>();
  for (const u of auth) if (ids.has(u.id) && u.email) emailById.set(u.id, u.email);
  for (const r of userRows) if (r.email) emailById.set(str(r.id), lower(r.email));
  const emailOf = (e: any) => emailById.get(str(e.user_id)) || lower(installMap.get(str(e.install_id))?.email) || null;
  const primaryAuth = authRows.find((u) => u.email === startEmail) || authRows[0] || null;
  const primaryEmail = startEmail || primaryAuth?.email || [...emails][0] || "";
  const cls = classify(primaryEmail, userRows, sales.length > 0);
  const mainRow = userRows.find((r) => normalizePlan(r.plan) !== "free") || userRows.find((r) => str(r.stripe_subscription_id)) || userRows[0] || {};
  const stripeSub = await stripeSubscription(mainRow);
  const firstInstall = [...installMap.values()][0];

  const usage = events.filter((e) => {
    const name = lower(e.event_name), mod = lower(e.module);
    return !NON_USAGE.has(name) && !["billing", "auth", "system", "subscription", "installation"].includes(mod);
  });
  const in30 = (e: any) => ms(e.created_at) >= now - 30 * DAY;
  const in7 = (e: any) => ms(e.created_at) >= now - 7 * DAY;

  // Uso por dia (últimos 30 dias, fuso de Brasília).
  const daily: { day: string; count: number }[] = [];
  const dayCounts = new Map<string, number>();
  for (const e of usage) if (in30(e)) dayCounts.set(dayKey(e.created_at), (dayCounts.get(dayKey(e.created_at)) || 0) + 1);
  for (let i = 29; i >= 0; i--) { const d = dayKey(new Date(now - i * DAY).toISOString()); daily.push({ day: d, count: dayCounts.get(d) || 0 }); }

  const moduleMap = new Map<string, { key: string; name: string; count: number; count30: number; lastAt: string; site: number; extension: number }>();
  for (const e of usage) {
    const key = str(e.module || e.event_name || "outro");
    const m = moduleMap.get(key) || { key, name: moduleLabel(key), count: 0, count30: 0, lastAt: str(e.created_at), site: 0, extension: 0 };
    m.count++; if (in30(e)) m.count30++;
    const s = surface(e); if (s === "site") m.site++; else if (s === "extension") m.extension++;
    if (ms(e.created_at) > ms(m.lastAt)) m.lastAt = str(e.created_at);
    moduleMap.set(key, m);
  }

  const sessions = new Set(usage.filter(in30).map((e) => str(e.session_id) || `d:${dayKey(e.created_at)}`));
  const quota = events.filter((e) => /quota_exhausted|limit_reached|limit_hit|usage_limit/i.test(str(e.event_name)));
  const upgrades = events.filter((e) => /upgrade_clicked|upgrade_prompt_clicked|subscribe_clicked/i.test(str(e.event_name)));
  const checkouts = events.filter((e) => /checkout_started|checkout_start|checkout_opened/i.test(str(e.event_name)));
  const logins = events.filter((e) => /login_success/i.test(str(e.event_name)));
  const aiOk = aiLog.filter((r: any) => r.ok);
  const monthKey = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit" }).format(new Date(now));
  const creditsMonth = aiCredits.filter((r: any) => !r.month_key || str(r.month_key) === monthKey).reduce((s: number, r: any) => s + (Number(r.used) || 0), 0);

  const lastLoginAt = maxDate(...authRows.map((u) => u.last_sign_in_at), ...logins.map((e) => e.created_at));
  const lastExtensionAt = maxDate(...[...installMap.values()].map((i) => i.last_seen));
  const lastAiAt = maxDate(aiLog[0]?.created_at, ...aiCredits.map((r: any) => Number(r.used) ? r.updated_at : null));
  const lastUseAt = maxDate(usage[0]?.created_at);
  const actions = usage.filter((e) => !PASSIVE.has(lower(e.event_name)));
  const lastEventActionAt = maxDate(actions[0]?.created_at);
  const lastOpenAt = maxDate(usage.find((e) => PASSIVE.has(lower(e.event_name)))?.created_at);

  // Extensão: desinstalada (evento da página de desinstalação), silenciosa ou ativa.
  const uninstallByInstall = new Map<string, string>();
  for (const e of events) if (str(e.event_name) === "extension_uninstalled" && !uninstallByInstall.has(str(e.install_id))) uninstallByInstall.set(str(e.install_id), e.created_at);
  const allInstalls = [...installMap.values()];
  const alive = allInstalls.filter((i) => { const gone = uninstallByInstall.get(str(i.install_id)); return !gone || ms(i.last_seen) > ms(gone) + 60_000; });
  const aliveLastSeen = maxDate(...alive.map((i) => i.last_seen));
  const silentDays = aliveLastSeen ? Math.floor((now - ms(aliveLastSeen)) / DAY) : null;
  const extensionState = !allInstalls.length ? "none" : !alive.length ? "uninstalled" : (silentDays ?? 999) > 7 ? "silent" : "active";
  const uninstalledAt = maxDate(...uninstallByInstall.values());
  // A sincronização automática da extensão não é atividade da pessoa.
  const lastActivityAt = maxDate(lastUseAt, lastLoginAt, lastAiAt);
  // Ação real = recurso usado ou TubeX AI (mesma regra das etiquetas da tabela).
  const lastActionAt = maxDate(lastEventActionAt, lastAiAt);
  const within7 = (v: any) => Boolean(v) && now - ms(v) <= 7 * DAY;
  const usageSignal = within7(lastActionAt) || within7(lastAiAt) ? "action" : within7(lastOpenAt) ? "open" : within7(lastLoginAt) ? "login" : extensionState === "active" ? "sync_only" : "none";
  const daysSince = lastActivityAt ? Math.floor((now - ms(lastActivityAt)) / DAY) : null;
  const status = daysSince === null ? "inactive" : daysSince <= 7 ? "active" : daysSince <= 30 ? "at_risk" : "inactive";

  // [fix plano 2026-12-04] O que o PAINEL DO SITE mostra para essa conta (mesma busca de
  // /api/account/plan): e-mails consultados e o plano de cada um. Explica "pagou e aparece FREE".
  let sitePlan: any = null;
  if (primaryAuth?.id) {
    try {
      const { data: full } = await supabaseAdmin.auth.admin.getUserById(primaryAuth.id);
      if (full?.user) {
        const r = await resolveAccountPlan(full.user);
        sitePlan = { plan: r.plan, email: r.email || null, ok: r.ok, emails: r.results.map((x) => ({ email: x.email, plan: x.plan, status: x.status, source: x.source })) };
      }
    } catch (error: any) {
      console.warn("[admin user-search] sitePlan:", error?.message || error);
    }
  }

  return json({
    profile: {
      name: str(mainRow.name || mainRow.full_name || primaryAuth?.name || firstInstall?.name || primaryEmail.split("@")[0] || "Sem nome"),
      email: primaryEmail,
      emails: [...ownEmails],
      avatar: primaryAuth?.avatar || firstInstall?.picture || null,
      ids: [...ids],
      kind: cls.kind,
      plan: cls.plan,
      billingStatus: cls.status || null,
      hasStripe: Boolean(str(mainRow.stripe_subscription_id)),
      subscribedAt: stripeSub?.startedAt || iso(mainRow.subscribed_at) || iso(mainRow.subscription_started_at) || minDate(...sales.map((s: any) => s.created_at)),
      subscription: stripeSub,
      createdAt: minDate(mainRow.created_at, ...authRows.map((u) => u.created_at), ...[...installMap.values()].map((i) => i.first_seen)),
      siteAccount: authRows.length > 0 || userRows.length > 0,
      loginProvider: primaryAuth?.provider || null,
      status,
      daysSinceActivity: daysSince,
    },
    last: { activityAt: lastActivityAt, actionAt: lastActionAt, openAt: lastOpenAt, useAt: lastUseAt, loginAt: lastLoginAt, extensionAt: lastExtensionAt, aiAt: lastAiAt },
    usageSignal,
    sitePlan,
    // Cada e-mail ligado à pessoa: da mesma conta ou provável pelo nome, e se está em uso.
    accounts: [...emails].map((e) => {
      const evs = events.filter((x) => emailOf(x) === e);
      const acts = evs.filter((x) => !NON_USAGE.has(lower(x.event_name)) && !PASSIVE.has(lower(x.event_name)));
      const login = maxDate(...auth.filter((u) => u.email === e).map((u) => u.last_sign_in_at));
      const inst = [...installMap.values()].filter((i) => lower(i.email) === e);
      const extSeen = maxDate(...inst.map((i) => i.last_seen));
      const lastAt = maxDate(evs.filter((x) => !NON_USAGE.has(lower(x.event_name)))[0]?.created_at, login);
      return {
        email: e,
        via: linkVia.get(e) || (e === primaryEmail ? "principal" : "mesma conta"),
        lastActivityAt: lastAt,
        lastActionAt: maxDate(acts[0]?.created_at),
        actions30: acts.filter(in30).length,
        loginAt: login,
        extension: inst.length ? (extSeen && now - ms(extSeen) <= 7 * DAY ? "active" : "silent") : "none",
        used: Boolean((lastAt && now - ms(lastAt) <= 30 * DAY) || (extSeen && now - ms(extSeen) <= 7 * DAY)),
      };
    }).sort((a, b) => (a.via === "principal" ? -1 : b.via === "principal" ? 1 : 0) || ms(b.lastActivityAt) - ms(a.lastActivityAt)),
    extensionStatus: { state: extensionState, lastSeen: lastExtensionAt, silentDays, uninstalledAt },
    summary: {
      events: events.length,
      actions: usage.length,
      actions30: usage.filter(in30).length,
      realActions30: actions.filter(in30).length,
      actions7: usage.filter(in7).length,
      activeDays30: dayCounts.size,
      sessions30: sessions.size,
      firstEventAt: events.length ? events[events.length - 1].created_at : null,
      site: usage.filter((e) => surface(e) === "site").length,
      extension: usage.filter((e) => surface(e) === "extension").length,
      quotaHits: quota.length,
      lastQuotaAt: quota[0]?.created_at || null,
      upgradeClicks: upgrades.length,
      checkouts: checkouts.length,
      aiRequests: aiLog.length,
      aiOk: aiOk.length,
      aiFailed: aiLog.length - aiOk.length,
      aiCreditsMonth: creditsMonth,
      truncated: byUser.truncated || byInstall.truncated,
      eventsError: byUser.error || byInstall.error || null,
    },
    daily,
    modules: [...moduleMap.values()].sort((a, b) => b.count - a.count).slice(0, 12),
    extension: [...installMap.values()].sort((a, b) => ms(b.last_seen) - ms(a.last_seen)).slice(0, 6).map((i) => ({
      email: i.email || null, version: i.extension_version || null, firstSeen: i.first_seen || null, lastSeen: i.last_seen || null, linked: Boolean(i.user_id),
    })),
    timeline: events.slice(0, 250).map((e) => ({
      at: str(e.created_at),
      event: str(e.event_name),
      label: eventLabel(str(e.event_name)),
      module: e.module ? moduleLabel(str(e.module)) : null,
      surface: surface(e),
      detail: str(e.properties?.feature || e.properties?.action || e.properties?.plan || e.properties?.error_code) || null,
      kind: NON_USAGE.has(lower(e.event_name)) ? "system" : PASSIVE.has(lower(e.event_name)) ? "open" : "action",
      email: emailOf(e),
    })),
    ai: aiLog.slice(0, 30).map((r: any) => ({ at: r.created_at, kind: r.kind || "chat", ok: Boolean(r.ok), code: r.code || null, credits: Number(r.credits) || 0 })),
    billing: {
      cancellations: cancellations.map((c: any) => ({ at: c.created_at, completedAt: c.completed_at || null, reason: c.reason || null, feedback: c.feedback || null, status: c.status || null })),
      sales: sales.map((s: any) => ({ plan: s.plan || null, status: s.status || null, at: s.last_payment_date || s.created_at || null })),
    },
    generatedAt: new Date(now).toISOString(),
  });
}

export async function GET(request: Request) {
  if (!(await ownerFromBearer(request).catch(() => false))) return json({ error: "Acesso restrito ao proprietário." }, 403);
  const url = new URL(request.url);
  const q = url.searchParams.get("q");
  if (q !== null) return search(q);
  return detail(url.searchParams.get("email") || "", url.searchParams.get("id") || "");
}
