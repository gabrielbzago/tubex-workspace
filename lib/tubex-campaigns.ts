import { createHash, createHmac } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { fetchAllPages } from "@/lib/tubex-paged";
import { getResendFromEmail } from "@/lib/resend-config";
import { resendPost } from "@/lib/resend-send";
import { RESERVE_URGENT, resendBudget } from "@/lib/resend-budget";
import { ownerEmails } from "@/lib/tubex-owner";
import { buildPayers, isTechnicalEmail } from "@/lib/tubex-campaign-audience";
import { fetchStripeSubscriptions } from "@/lib/tubex-stripe-reconcile";
import { consentMap } from "@/lib/tubex-marketing";

// [08/12/2026] Filtros da campanha: tempo de uso (dias desde a 1ª instalação
// da extensão ou criação da conta) e plano (pagantes / free). Se os dados do
// filtro falharem, a campanha NÃO é enviada (melhor não mandar do que mandar
// para todo mundo).
export type Filters = { minDays: number; audience: "all" | "paid" | "free" };
export function readFilters(src: any): Filters {
  const minDays = [0, 7, 14, 30, 60].includes(Number(src?.minDays)) ? Number(src.minDays) : 0;
  const audience = src?.audience === "paid" || src?.audience === "free" ? src.audience : "all";
  return { minDays, audience };
}
// [08/12/2026] Tipo "feedback": pedido de opinião/avaliação sobre o serviço,
// vai para todas as contas (site + quem logou na extensão), sem depender do
// consentimento de marketing. Quem clicou em "não quero receber" fica em
// tubex_email_optouts (kind = feedback) e nunca recebe. Se a lista de
// descadastros não puder ser lida, nada é enviado.
export type CampaignType = "marketing" | "feedback";
export const readType = (v: unknown): CampaignType => v === "feedback" ? "feedback" : "marketing";

async function feedbackRecipients() {
  const [auth, installs, optouts] = await Promise.all([
    fetchAllPages((from, to) => supabaseAdmin.auth.admin.listUsers({ page: Math.floor(from / 1000) + 1, perPage: 1000 }).then(({ data, error }) => ({ data: data?.users as any[] || null, error: error ? { message: error.message } : null })), { maxRows: 50_000 }),
    fetchAllPages((from, to) => supabaseAdmin.from("tubex_installations").select("email,name,first_seen").not("email", "is", null).range(from, to)),
    fetchAllPages((from, to) => supabaseAdmin.from("tubex_email_optouts").select("email").eq("kind", "feedback").range(from, to)),
  ]);
  if (optouts.error) throw new Error("Não consegui ler a lista de descadastros (rode o SQL tubex-email-optouts-20261208.sql). Nada foi enviado.");
  if (auth.error || installs.error || auth.truncated || installs.truncated || optouts.truncated) throw new Error("Não foi possível montar a lista agora. Nada foi enviado.");
  const blocked = new Set((optouts.rows || []).map((r: any) => String(r.email || "").trim().toLowerCase()));
  const byEmail = new Map<string, any>();
  const links = new Map<string, string[]>();
  for (const user of auth.rows as any[]) {
    const email = String(user.email || "").trim().toLowerCase();
    const linked = user.app_metadata?.tubex_plan_emails;
    if (email && Array.isArray(linked)) links.set(email, linked.map((e: any) => String(e || "").trim().toLowerCase()).filter(Boolean));
    if (!email || blocked.has(email) || byEmail.has(email)) continue;
    byEmail.set(email, { id: String(user.id), email, name: String(user.user_metadata?.full_name || user.user_metadata?.name || email.split("@")[0]), createdAt: Date.parse(user.created_at) });
  }
  for (const row of installs.rows as any[]) {
    const email = String(row.email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || blocked.has(email) || byEmail.has(email)) continue;
    byEmail.set(email, { id: "", email, name: String(row.name || email.split("@")[0]).slice(0, 80), createdAt: Date.parse(row.first_seen) });
  }
  return { list: [...byEmail.values()], blocked, links };
}

export type Audience = { list: any[]; detail: string };
export async function filteredRecipients(filters: Filters, type: CampaignType = "marketing"): Promise<Audience> {
  const base = type === "feedback" ? await feedbackRecipients() : { list: await recipients(), blocked: new Set<string>(), links: new Map<string, string[]>() };
  // Canal de marca tem e-mail técnico do Google que não recebe mensagens: enviar só gera devolução.
  let list = base.list.filter((r: any) => !isTechnicalEmail(r.email));
  if (!filters.minDays && filters.audience === "all") return { list: list.map((r: any) => ({ ...r, since: Number.isFinite(r.createdAt) ? r.createdAt : Infinity })).sort((x: any, y: any) => (x.since === y.since ? 0 : x.since - y.since) || x.email.localeCompare(y.email)), detail: "" };
  const [installs, users, stripe] = await Promise.all([
    filters.minDays ? fetchAllPages((from, to) => supabaseAdmin.from("tubex_installations").select("email,first_seen").not("email", "is", null).range(from, to)) : Promise.resolve({ rows: [] as any[] } as any),
    filters.audience !== "all" ? fetchAllPages((from, to) => supabaseAdmin.from("users").select("email,plan,status,stripe_customer_id,stripe_subscription_id").range(from, to)) : Promise.resolve({ rows: [] as any[] } as any),
    filters.audience !== "all" ? fetchStripeSubscriptions() : Promise.resolve(null),
  ]);
  if ((installs as any).error || (users as any).error || (installs as any).truncated || (users as any).truncated) throw new Error("Não foi possível aplicar os filtros agora. Nada foi enviado.");
  if (stripe && !(stripe.ok && stripe.complete)) throw new Error("Não consegui ler as assinaturas no Stripe agora. Nada foi enviado. Clique em Atualizar para tentar de novo.");
  const firstSeen = new Map<string, number>();
  for (const row of (installs as any).rows || []) {
    const email = String(row.email || "").trim().toLowerCase(); const t = Date.parse(row.first_seen);
    if (email && Number.isFinite(t) && (!firstSeen.has(email) || t < firstSeen.get(email)!)) firstSeen.set(email, t);
  }
  let detail = "";
  if (stripe) {
    const owners = new Set(ownerEmails());
    const { payers, liveSubscriptions } = buildPayers((users as any).rows || [], stripe.subs, base.links, owners);
    const byEmail = new Map(list.map((r: any) => [r.email, r]));
    if (filters.audience === "free") {
      const paying = new Set(payers.flatMap((payer) => payer.emails));
      list = list.filter((r: any) => !paying.has(r.email) && !owners.has(r.email));
    } else {
      let optedOut = 0, unreachable = 0;
      const chosen = new Map<string, any>();
      for (const payer of payers) {
        const known = [payer.primary, ...payer.emails].map((email) => byEmail.get(email)).filter(Boolean);
        // Descadastro de qualquer e-mail da pessoa vale para ela toda.
        if (payer.emails.some((email) => base.blocked.has(email))) { optedOut++; continue; }
        // Opinião: vai no e-mail da assinatura. Novidades: só no e-mail que deu o aceite.
        const target = type === "feedback" ? payer.primary : known[0]?.email || "";
        if (!target) { unreachable++; continue; }
        const times = [payer.since, ...known.map((r: any) => r.createdAt), ...payer.emails.map((email) => firstSeen.get(email))].filter((t): t is number => Number.isFinite(t));
        chosen.set(target, { id: byEmail.get(target)?.id || "", email: target, name: known[0]?.name || target.split("@")[0], createdAt: times.length ? Math.min(...times) : NaN, subscribedAt: payer.since });
      }
      list = [...chosen.values()];
      detail = `${liveSubscriptions} assinaturas ativas no Stripe, ${payers.length} assinantes no total (contando liberações manuais).`
        + (optedOut ? ` ${optedOut} descadastrado(s).` : "")
        + (unreachable ? type === "feedback" ? ` ${unreachable} sem e-mail válido.` : ` ${unreachable} não aceitaram receber novidades.` : "");
    }
  }
  if (filters.minDays) {
    const cutoff = Date.now() - filters.minDays * 86_400_000;
    const before = list.length;
    list = list.filter((r: any) => Math.min(firstSeen.get(r.email) ?? Infinity, Number.isFinite(r.createdAt) ? r.createdAt : Infinity) <= cutoff);
    if (detail && before > list.length) detail += ` ${before - list.length} usam há menos de ${filters.minDays} dias.`;
  }
  // Dos mais antigos para os mais novos: data da assinatura; sem ela, o primeiro uso conhecido.
  const age = (r: any) => Number.isFinite(r.subscribedAt) ? r.subscribedAt : Number.isFinite(r.createdAt) ? r.createdAt : Infinity;
  list = list.map((r: any) => ({ ...r, since: age(r) })).sort((x: any, y: any) => (x.since === y.since ? 0 : x.since - y.since) || x.email.localeCompare(y.email));
  return { list, detail };
}

async function recipients() {
  const [auth, prefsResult] = await Promise.all([
    fetchAllPages((from, to) => supabaseAdmin.auth.admin.listUsers({ page: Math.floor(from / 1000) + 1, perPage: 1000 }).then(({ data, error }) => ({ data: data?.users as any[] || null, error: error ? { message: error.message } : null })), { maxRows: 50_000 }),
    fetchAllPages((from, to) => supabaseAdmin.from("achievement_preferences").select("user_id,email_enabled,marketing_enabled").range(from, to)),
  ]);
  const optedIn = new Map((prefsResult.rows || []).map((row: any) => [String(row.user_id), row.marketing_enabled === true]));
  // [08/12/2026] Aceite sincronizado site + extensão (tubex_marketing_consent, por
  // e-mail): quando existe resposta lá, ela vale. Se a tabela ainda não existir,
  // segue só com o aceite do site (comportamento antigo).
  let consent = new Map<string, boolean>();
  try { consent = await consentMap(); } catch (e: any) { console.warn("[TubeX campaigns] consent:", e?.message || e); }
  const accepted = (email: string, userId: string) => consent.has(email) ? consent.get(email) === true : optedIn.get(userId) === true;
  const list = auth.rows.filter((user: any) => user.email && accepted(String(user.email).trim().toLowerCase(), String(user.id)))
    .map((user: any) => ({ id: String(user.id), email: String(user.email).trim().toLowerCase(), name: String(user.user_metadata?.full_name || user.user_metadata?.name || user.email.split("@")[0]), createdAt: Date.parse(user.created_at) }))
    .filter((user: any, index: number, all: any[]) => all.findIndex((candidate) => candidate.email === user.email) === index);
  // Quem aceitou só pela extensão (sem conta no site).
  const known = new Set(list.map((r: any) => r.email));
  for (const [email, ok] of consent) {
    if (ok && !known.has(email) && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { list.push({ id: "", email, name: email.split("@")[0], createdAt: NaN }); known.add(email); }
  }
  return list;
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] || char));
// Links https:// no texto viram clicáveis (depois do escape, só URLs simples).
const linkify = (html: string) => html.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (url) => `<a href="${url}" style="color:#b7791f;font-weight:700">${url}</a>`);
function unsubscribeUrl(userId: string, email: string, kind: CampaignType = "marketing") {
  const payload = Buffer.from(JSON.stringify(kind === "feedback" ? { userId, email, kind } : { userId, email })).toString("base64url");
  const signature = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY || "").update(payload).digest("base64url");
  return `${process.env.NEXT_PUBLIC_APP_URL || "https://tubex.app.br"}/api/email/unsubscribe?token=${payload}.${signature}`;
}


export function campaignMessage(input: { from: string; recipient: any; subject: string; content: string; type: CampaignType }) {
  const { from, recipient, subject, content, type } = input;
  const unsub = unsubscribeUrl(recipient.id, recipient.email, type);
  const footer = type === "feedback"
    ? `Você recebe este e-mail porque usa o TubeX. Não quer mais pedidos de opinião? <a href="${unsub}">Descadastrar</a>.`
    : `Você recebe este comunicado porque ativou novidades por e-mail nas preferências do TubeX. <a href="${unsub}">Cancelar inscrição</a>.`;
  return {
    from, to: [recipient.email], subject,
    headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    html: `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;padding:28px;color:#171923;line-height:1.6"><div style="background:#171923;color:#f5c84c;padding:18px 22px;border-radius:12px;font-size:22px;font-weight:800">TubeX</div><p>Olá, ${escapeHtml(recipient.name)}!</p><div>${linkify(escapeHtml(content)).replace(/\n/g, "<br>")}</div><p style="margin-top:28px;font-size:12px;color:#697386">${footer}</p></div>`,
  };
}

/** Registro em "Envios recentes". Sem o SQL de 29/12, só entra quem tem conta no site. */
export async function logCampaign(rows: { user_id: string | null; email: string; kind: string; status: string; provider_id?: string | null; error?: string }[]) {
  const { error } = await supabaseAdmin.from("achievement_email_logs").insert(rows);
  if (error) { const known = rows.filter((row) => row.user_id); if (known.length) await supabaseAdmin.from("achievement_email_logs").insert(known); }
}

/* ---------------- Campanha aos poucos ---------------- */

const CAMPAIGNS = "tubex_email_campaigns";
const SENDS = "tubex_email_campaign_sends";
const saoPauloToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/** Quantos e-mails as campanhas ativas ainda vão usar hoje. A fila de conquistas comuns deixa esse espaço livre. */
export async function campaignSlotsToday(): Promise<number> {
  const { data, error } = await supabaseAdmin.from(CAMPAIGNS).select("per_day,last_run_on").eq("status", "active");
  if (error) return 0;
  const today = saoPauloToday();
  return (data || []).filter((row: any) => String(row.last_run_on || "") < today).reduce((sum: number, row: any) => sum + Number(row.per_day || 0), 0);
}

export type RunResult = { sent: number; left: number; note: string };

/**
 * Envia a parte de hoje de uma campanha. Roda no máximo uma vez por dia por campanha, monta a lista de
 * novo a cada dia (quem se descadastrou ou cancelou sai) e reserva cada pessoa antes de enviar.
 */
export async function runCampaign(id: string): Promise<RunResult> {
  const today = saoPauloToday();
  const { data: claimedDay, error: dayError } = await supabaseAdmin.from(CAMPAIGNS).update({ last_run_on: today, updated_at: new Date().toISOString() })
    .eq("id", id).eq("status", "active").or(`last_run_on.is.null,last_run_on.lt.${today}`).select("*");
  if (dayError) throw new Error(dayError.message);
  const campaign: any = claimedDay?.[0];
  if (!campaign) return { sent: 0, left: 0, note: "A parte de hoje desta campanha já foi enviada." };
  const save = (values: Record<string, unknown>) => supabaseAdmin.from(CAMPAIGNS).update({ ...values, updated_at: new Date().toISOString() }).eq("id", id);
  // Nada saiu: libera o dia para uma nova tentativa ainda hoje.
  const giveBack = async (note: string): Promise<RunResult> => { await save({ last_run_on: null, last_error: note }); return { sent: 0, left: -1, note }; };

  const from = getResendFromEmail();
  if (!process.env.RESEND_API_KEY || !from) return giveBack("Resend não configurado.");
  const type = readType(campaign.type);
  let queue: any[], already = 0;
  try {
    const [{ list }, done] = await Promise.all([
      filteredRecipients(readFilters({ minDays: campaign.min_days, audience: campaign.audience }), type),
      fetchAllPages((start, end) => supabaseAdmin.from(SENDS).select("email").eq("campaign_id", id).order("email").range(start, end)),
    ]);
    if (done.error || done.truncated) throw new Error("Não consegui ler quem já recebeu. Nada foi enviado.");
    const received = new Set(done.rows.map((row: any) => row.email));
    already = received.size;
    queue = list.filter((r: any) => !received.has(r.email));
  } catch (error: any) { return giveBack(String(error?.message || "Falha ao montar a lista.").slice(0, 300)); }
  if (!queue.length) { await save({ status: "done", total: already, last_error: null }); return { sent: 0, left: 0, note: "Todos já receberam." }; }

  const budget = await resendBudget();
  if (!budget) return giveBack("Não consegui ler a cota do Resend. Nada foi enviado.");
  const size = Math.min(Number(campaign.per_day), 100, Math.max(0, budget.remaining - RESERVE_URGENT));
  if (size < 1) { await save({ total: already + queue.length, last_error: "A cota do Resend de hoje acabou. Continua amanhã." }); return { sent: 0, left: queue.length, note: "A cota do Resend de hoje acabou. Continua amanhã." }; }

  const picked = queue.slice(0, size);
  const { data: reserved, error: reserveError } = await supabaseAdmin.from(SENDS)
    .upsert(picked.map((r: any) => ({ campaign_id: id, email: r.email })), { onConflict: "campaign_id,email", ignoreDuplicates: true }).select("email");
  if (reserveError) return giveBack(reserveError.message.slice(0, 300));
  const mine = new Set((reserved || []).map((row: any) => row.email));
  const group = picked.filter((r: any) => mine.has(r.email));
  if (!group.length) return { sent: 0, left: queue.length, note: "" };
  const emails = group.map((r: any) => r.email);
  const kind = `campaign:${type === "feedback" ? "feedback:" : ""}${id}`;

  const response = await resendPost("/emails/batch", group.map((recipient: any) => campaignMessage({ from, recipient, subject: campaign.subject, content: campaign.content, type })), {
    idempotencyKey: `tubex-campaign-${createHash("sha256").update([id, ...emails].join("|")).digest("hex")}`, maxWaitMs: 12_000,
  });
  if (!response.ok) {
    // Recusado (4xx): ninguém recebeu, volta para a fila. Queda de rede ou 5xx: pode ter saído, então não repete.
    const refused = response.status >= 400 && response.status < 500;
    if (refused) await supabaseAdmin.from(SENDS).delete().eq("campaign_id", id).in("email", emails);
    else await supabaseAdmin.from(SENDS).update({ status: "uncertain" }).eq("campaign_id", id).in("email", emails);
    await logCampaign(group.map((r: any) => ({ user_id: r.id || null, email: r.email, kind, status: refused ? "failed" : "uncertain", error: response.error.slice(0, 500) })));
    await save({ total: already + queue.length, last_error: response.error.slice(0, 300) });
    return { sent: 0, left: queue.length, note: `O Resend recusou o envio: ${response.error}` };
  }
  const ids: any[] = Array.isArray(response.data?.data) ? response.data.data : [];
  await supabaseAdmin.from(SENDS).update({ status: "sent" }).eq("campaign_id", id).in("email", emails);
  await logCampaign(group.map((r: any, index: number) => ({ user_id: r.id || null, email: r.email, kind, status: "sent", provider_id: ids[index]?.id || null })));
  const left = queue.length - group.length;
  await save({ total: already + queue.length, last_error: null });
  // Pausar ou cancelar durante o envio continua valendo: só encerra se ainda estiver ativa.
  if (!left) await supabaseAdmin.from(CAMPAIGNS).update({ status: "done" }).eq("id", id).eq("status", "active");
  return { sent: group.length, left, note: "" };
}

/** Campanhas para a tela. null = o SQL de 29/12 ainda não foi rodado. */
export async function listCampaigns() {
  const { data, error } = await supabaseAdmin.from(CAMPAIGNS).select("id,subject,type,audience,min_days,per_day,status,last_run_on,total,last_error,created_at").order("created_at", { ascending: false }).limit(8);
  if (error) return null;
  return Promise.all((data || []).map(async (row: any) => {
    const { count } = await supabaseAdmin.from(SENDS).select("email", { count: "exact", head: true }).eq("campaign_id", row.id);
    return { ...row, sent: count || 0 };
  }));
}

export async function createCampaign(input: { subject: string; content: string; type: CampaignType; filters: Filters; perDay: number; total: number }) {
  const { data, error } = await supabaseAdmin.from(CAMPAIGNS).insert({
    subject: input.subject, content: input.content, type: input.type, audience: input.filters.audience, min_days: input.filters.minDays, per_day: input.perDay, total: input.total,
  }).select("id").single();
  if (error) throw new Error(error.code === "23505" ? "Esta mesma campanha já está em andamento." : "Rode o SQL supabase/tubex-email-campaigns-20261229.sql no Supabase para usar o envio aos poucos.");
  return String(data.id);
}

export async function setCampaignStatus(id: string, status: "active" | "paused" | "canceled") {
  const { data, error } = await supabaseAdmin.from(CAMPAIGNS).update({ status, updated_at: new Date().toISOString() }).eq("id", id).in("status", ["active", "paused"]).select("id");
  if (error) throw new Error(error.message);
  return Boolean(data?.length);
}

export async function runActiveCampaigns(deadline: number) {
  const { data, error } = await supabaseAdmin.from(CAMPAIGNS).select("id").eq("status", "active").order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  const results: (RunResult & { id: string })[] = [];
  for (const row of data || []) {
    if (Date.now() > deadline) break;
    try { results.push({ id: row.id, ...(await runCampaign(String(row.id))) }); }
    catch (failure: any) { results.push({ id: row.id, sent: 0, left: -1, note: String(failure?.message || failure).slice(0, 200) }); }
  }
  return results;
}
