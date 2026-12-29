import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { isTubeXOwner, ownerDeliveryEmail } from "@/lib/tubex-owner";
import { fetchAllPages } from "@/lib/tubex-paged";
import { createHmac } from "node:crypto";
import { getResendFromEmail } from "@/lib/resend-config";
import { resendLastEvent, resendPost } from "@/lib/resend-send";
import { consentMap } from "@/lib/tubex-marketing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function owner(request: Request) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  return !error && data.user && await isTubeXOwner(data.user) ? data.user : null;
}

// [08/12/2026] Filtros da campanha: tempo de uso (dias desde a 1ª instalação
// da extensão ou criação da conta) e plano (pagantes / free). Se os dados do
// filtro falharem, a campanha NÃO é enviada (melhor não mandar do que mandar
// para todo mundo).
type Filters = { minDays: number; audience: "all" | "paid" | "free" };
const PAID = new Set(["start", "member", "pro", "expert", "agency", "owner"]);
function readFilters(src: any): Filters {
  const minDays = [0, 7, 14, 30, 60].includes(Number(src?.minDays)) ? Number(src.minDays) : 0;
  const audience = src?.audience === "paid" || src?.audience === "free" ? src.audience : "all";
  return { minDays, audience };
}
// [08/12/2026] Tipo "feedback": pedido de opinião/avaliação sobre o serviço,
// vai para todas as contas (site + quem logou na extensão), sem depender do
// consentimento de marketing. Quem clicou em "não quero receber" fica em
// tubex_email_optouts (kind = feedback) e nunca recebe. Se a lista de
// descadastros não puder ser lida, nada é enviado.
type CampaignType = "marketing" | "feedback";
const readType = (v: unknown): CampaignType => v === "feedback" ? "feedback" : "marketing";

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
  for (const user of auth.rows as any[]) {
    const email = String(user.email || "").trim().toLowerCase();
    if (!email || blocked.has(email) || byEmail.has(email)) continue;
    byEmail.set(email, { id: String(user.id), email, name: String(user.user_metadata?.full_name || user.user_metadata?.name || email.split("@")[0]), createdAt: Date.parse(user.created_at) });
  }
  for (const row of installs.rows as any[]) {
    const email = String(row.email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || blocked.has(email) || byEmail.has(email)) continue;
    byEmail.set(email, { id: "", email, name: String(row.name || email.split("@")[0]).slice(0, 80), createdAt: Date.parse(row.first_seen) });
  }
  return [...byEmail.values()];
}

// Canal de marca: e-mail técnico do Google que não recebe mensagens. Enviar para ele só gera devolução.
const isTechnicalEmail = (email: string) => /@pages\.plusgoogle\.com$/i.test(email);

async function filteredRecipients(filters: Filters, type: CampaignType = "marketing") {
  const list = (type === "feedback" ? await feedbackRecipients() : await recipients()).filter((r: any) => !isTechnicalEmail(r.email));
  if (!filters.minDays && filters.audience === "all") return list;
  const [installs, users] = await Promise.all([
    filters.minDays ? fetchAllPages((from, to) => supabaseAdmin.from("tubex_installations").select("email,first_seen").not("email", "is", null).range(from, to)) : Promise.resolve({ rows: [] as any[] } as any),
    filters.audience !== "all" ? fetchAllPages((from, to) => supabaseAdmin.from("users").select("email,plan").range(from, to)) : Promise.resolve({ rows: [] as any[] } as any),
  ]);
  if ((installs as any).error || (users as any).error || (installs as any).truncated || (users as any).truncated) throw new Error("Não foi possível aplicar os filtros agora. Nada foi enviado.");
  const firstSeen = new Map<string, number>();
  for (const row of (installs as any).rows || []) {
    const email = String(row.email || "").trim().toLowerCase(); const t = Date.parse(row.first_seen);
    if (email && Number.isFinite(t) && (!firstSeen.has(email) || t < firstSeen.get(email)!)) firstSeen.set(email, t);
  }
  const planByEmail = new Map<string, string>();
  for (const row of (users as any).rows || []) {
    const email = String(row.email || "").trim().toLowerCase(); const plan = String(row.plan || "free").toLowerCase();
    if (!email) continue;
    // Linha duplicada: vale o maior (pagante ganha).
    if (!planByEmail.has(email) || PAID.has(plan)) planByEmail.set(email, plan);
  }
  const cutoff = Date.now() - filters.minDays * 86_400_000;
  return list.filter((r: any) => {
    if (filters.minDays) {
      const since = Math.min(firstSeen.get(r.email) ?? Infinity, Number.isFinite(r.createdAt) ? r.createdAt : Infinity);
      if (!(since <= cutoff)) return false;
    }
    if (filters.audience !== "all") {
      const paid = PAID.has(planByEmail.get(r.email) || "free");
      if (filters.audience === "paid" ? !paid : paid) return false;
    }
    return true;
  });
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

export async function GET(request: Request) {
  if (!await owner(request)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const url = new URL(request.url);
  let list: any[] = [];
  let filterError = "";
  const listPromise = filteredRecipients(readFilters({ minDays: url.searchParams.get("minDays"), audience: url.searchParams.get("audience") }), readType(url.searchParams.get("type"))).catch((e: any) => { filterError = e?.message || "filtro"; return []; });
  const [listResult, logs] = await Promise.all([
    listPromise,
    supabaseAdmin.from("achievement_email_logs").select("id,email,kind,status,created_at,error").like("kind", "campaign:%").order("created_at", { ascending: false }).limit(30),
  ]);
  list = listResult;
  return NextResponse.json({ recipients: list.length, filterError: filterError || null, recent: logs.data || [], emailReady: Boolean(process.env.RESEND_API_KEY && getResendFromEmail()) }, { headers: { "Cache-Control": "private, no-store" } });
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] || char));
// Links https:// no texto viram clicáveis (depois do escape, só URLs simples).
const linkify = (html: string) => html.replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, (url) => `<a href="${url}" style="color:#b7791f;font-weight:700">${url}</a>`);
function unsubscribeUrl(userId: string, email: string, kind: CampaignType = "marketing") {
  const payload = Buffer.from(JSON.stringify(kind === "feedback" ? { userId, email, kind } : { userId, email })).toString("base64url");
  const signature = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY || "").update(payload).digest("base64url");
  return `${process.env.NEXT_PUBLIC_APP_URL || "https://tubex.app.br"}/api/email/unsubscribe?token=${payload}.${signature}`;
}

export async function POST(request: Request) {
  const admin = await owner(request);
  if (!admin) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const from = getResendFromEmail();
  if (!process.env.RESEND_API_KEY || !from) return NextResponse.json({ error: "Configure RESEND_API_KEY e RESEND_FROM_EMAIL." }, { status: 503 });
  const body = await request.json().catch(() => ({}));
  const subject = String(body.subject || "").trim().slice(0, 160);
  const content = String(body.content || "").trim().slice(0, 12_000);
  if (subject.length < 3 || content.length < 5) return NextResponse.json({ error: "Informe um assunto e uma mensagem válida." }, { status: 400 });
  const type = readType(body.type);
  // Teste: manda só para o e-mail do próprio Owner, com o mesmo layout.
  let list: any[];
  if (body.test === true) {
    list = [{ id: String(admin.id), email: await ownerDeliveryEmail(admin), name: String(admin.user_metadata?.full_name || admin.user_metadata?.name || "Owner") }].filter(r => r.email);
  } else {
    try { list = await filteredRecipients(readFilters(body), type); }
    catch (error: any) { return NextResponse.json({ error: error?.message || "Falha nos filtros. Nada foi enviado." }, { status: 503 }); }
  }
  const campaign = `campaign:${type === "feedback" ? "feedback:" : ""}${body.test === true ? "test:" : ""}${crypto.randomUUID()}`;
  let sent = 0, failed = 0, firstId = "", lastError = "";
  for (let offset = 0; offset < list.length; offset += 100) {
    const group = list.slice(offset, offset + 100);
    const batch = group.map((recipient) => {
      const unsub = unsubscribeUrl(recipient.id, recipient.email, type);
      const footer = type === "feedback"
        ? `Você recebe este e-mail porque usa o TubeX. Não quer mais pedidos de opinião? <a href="${unsub}">Descadastrar</a>.`
        : `Você recebe este comunicado porque ativou novidades por e-mail nas preferências do TubeX. <a href="${unsub}">Cancelar inscrição</a>.`;
      return {
      from, to: [recipient.email], subject,
      headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      html: `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;padding:28px;color:#171923;line-height:1.6"><div style="background:#171923;color:#f5c84c;padding:18px 22px;border-radius:12px;font-size:22px;font-weight:800">TubeX</div><p>Olá, ${escapeHtml(recipient.name)}!</p><div>${linkify(escapeHtml(content)).replace(/\n/g, "<br>")}</div><p style="margin-top:28px;font-size:12px;color:#697386">${footer}</p></div>`,
      };
    });
    try {
      // Um destinatário por mensagem evita expor os e-mails uns aos outros.
      // Cada lote de até 100 e-mails conta como UMA requisição no limite do Resend.
      const response = await resendPost("/emails/batch", batch, { idempotencyKey: `${campaign}:${offset}`, maxWaitMs: 12_000 });
      if (!response.ok) throw new Error(response.error);
      const ids: any[] = Array.isArray(response.data?.data) ? response.data.data : [];
      firstId ||= String(ids[0]?.id || "");
      await supabaseAdmin.from("achievement_email_logs").insert(group.map((recipient, index) => ({ user_id: recipient.id || null, email: recipient.email, kind: campaign, status: "sent", provider_id: ids[index]?.id || null })));
      sent += group.length;
    } catch (error: any) {
      lastError = String(error?.message || error).slice(0, 300);
      await supabaseAdmin.from("achievement_email_logs").insert(group.map((recipient) => ({ user_id: recipient.id || null, email: recipient.email, kind: campaign, status: "failed", error: String(error?.message || error).slice(0, 500) })));
      failed += group.length;
    }
  }
  if (body.test === true) {
    // "Aceito pelo Resend" não é "entregue": espera um pouco e lê o que aconteceu com o teste.
    let lastEvent = "";
    if (sent && firstId) { await new Promise((resolve) => setTimeout(resolve, 4000)); lastEvent = await resendLastEvent(firstId); }
    return NextResponse.json({ success: true, recipients: list.length, sent, failed, to: list[0]?.email || "", lastEvent, error: lastError || null });
  }
  return NextResponse.json({ success: true, recipients: list.length, sent, failed, error: lastError || null });
}
