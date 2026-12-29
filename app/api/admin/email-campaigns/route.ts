import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { isTubeXOwner, ownerDeliveryEmail } from "@/lib/tubex-owner";
import { getResendFromEmail } from "@/lib/resend-config";
import { resendLastEvent, resendPost } from "@/lib/resend-send";
import { RESERVE_SYSTEM, RESERVE_URGENT, resendBudget, resendDailyLimit } from "@/lib/resend-budget";
import { campaignMessage, createCampaign, filteredRecipients, listCampaigns, logCampaign, readFilters, readType, runCampaign, setCampaignStatus, type Audience } from "@/lib/tubex-campaigns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function owner(request: Request) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  return !error && data.user && await isTubeXOwner(data.user) ? data.user : null;
}

// O lote do Resend aceita até 100 e-mails.
const maxPerDay = () => Math.max(1, Math.min(100, resendDailyLimit() - RESERVE_URGENT));

export async function GET(request: Request) {
  if (!await owner(request)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const url = new URL(request.url);
  let filterError = "";
  const listPromise = filteredRecipients(readFilters({ minDays: url.searchParams.get("minDays"), audience: url.searchParams.get("audience") }), readType(url.searchParams.get("type"))).catch((e: any) => { filterError = e?.message || "filtro"; return { list: [], detail: "" } as Audience; });
  const [{ list, detail }, logs, campaigns, budget] = await Promise.all([
    listPromise,
    supabaseAdmin.from("achievement_email_logs").select("id,email,kind,status,created_at,error").like("kind", "campaign:%").order("created_at", { ascending: false }).limit(30),
    listCampaigns(),
    resendBudget(),
  ]);
  return NextResponse.json({ recipients: list.length, detail,
    oldest: list.slice(0, 3).map((r: any) => ({ email: r.email, since: Number.isFinite(r.since) ? new Date(r.since).toISOString() : null })),
    campaigns, maxPerDay: maxPerDay(), quota: budget && Number.isFinite(budget.limit) ? { limit: budget.limit, used: budget.used } : null,
    filterError: filterError || null, recent: logs.data || [], emailReady: Boolean(process.env.RESEND_API_KEY && getResendFromEmail()) }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: Request) {
  const admin = await owner(request);
  if (!admin) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const from = getResendFromEmail();
  if (!process.env.RESEND_API_KEY || !from) return NextResponse.json({ error: "Configure RESEND_API_KEY e RESEND_FROM_EMAIL." }, { status: 503 });
  const body = await request.json().catch(() => ({}));
  if (["pause", "resume", "cancel"].includes(body.action)) {
    try {
      const changed = await setCampaignStatus(String(body.id || ""), body.action === "pause" ? "paused" : body.action === "resume" ? "active" : "canceled");
      return changed ? NextResponse.json({ success: true }) : NextResponse.json({ error: "Esta campanha já terminou." }, { status: 409 });
    } catch { return NextResponse.json({ error: "Não foi possível mudar a campanha agora." }, { status: 500 }); }
  }
  const subject = String(body.subject || "").trim().slice(0, 160);
  const content = String(body.content || "").trim().slice(0, 12_000);
  if (subject.length < 3 || content.length < 5) return NextResponse.json({ error: "Informe um assunto e uma mensagem válida." }, { status: 400 });
  const type = readType(body.type);
  // Teste: manda só para o e-mail do próprio Owner, com o mesmo layout.
  let list: any[];
  if (body.test === true) {
    list = [{ id: String(admin.id), email: await ownerDeliveryEmail(admin), name: String(admin.user_metadata?.full_name || admin.user_metadata?.name || "Owner") }].filter(r => r.email);
  } else {
    try { ({ list } = await filteredRecipients(readFilters(body), type)); }
    catch (error: any) { return NextResponse.json({ error: error?.message || "Falha nos filtros. Nada foi enviado." }, { status: 503 }); }
  }
  if (body.action === "schedule") {
    const perDay = Math.floor(Number(body.perDay));
    if (!(perDay >= 1 && perDay <= maxPerDay())) return NextResponse.json({ error: `Escolha de 1 a ${maxPerDay()} e-mails por dia.` }, { status: 400 });
    if (!list.length) return NextResponse.json({ error: "Nenhum destinatário com esses filtros." }, { status: 400 });
    let id = "";
    try { id = await createCampaign({ subject, content, type, filters: readFilters(body), perDay, total: list.length }); }
    catch (error: any) { return NextResponse.json({ error: error?.message || "Não foi possível agendar." }, { status: 409 }); }
    // A campanha já existe: se a primeira parte falhar, ela segue na fila para a próxima rodada.
    const first = await runCampaign(id).catch((error: any) => ({ sent: 0, left: list.length, note: `A primeira parte não saiu agora (${error?.message || "erro"}). Ela tenta de novo na próxima rodada.` }));
    return NextResponse.json({ success: true, scheduled: true, id, total: list.length, ...first });
  }
  if (body.test !== true) {
    // Tudo de uma vez só se couber na cota de hoje: senão parte da lista ficaria sem receber.
    const budget = await resendBudget();
    const room = budget ? Math.max(0, budget.remaining - RESERVE_SYSTEM) : Infinity;
    if (list.length > room) return NextResponse.json({ error: `Hoje ainda cabem ${room} e-mails na cota do Resend e a lista tem ${list.length}. Nada foi enviado. Use "Aos poucos".` }, { status: 409 });
  }
  const campaign = `campaign:${type === "feedback" ? "feedback:" : ""}${body.test === true ? "test:" : ""}${crypto.randomUUID()}`;
  let sent = 0, failed = 0, firstId = "", lastError = "";
  for (let offset = 0; offset < list.length; offset += 100) {
    const group = list.slice(offset, offset + 100);
    const batch = group.map((recipient) => campaignMessage({ from, recipient, subject, content, type }));
    try {
      // Um destinatário por mensagem evita expor os e-mails uns aos outros.
      // Cada lote de até 100 e-mails conta como UMA requisição no limite do Resend.
      const response = await resendPost("/emails/batch", batch, { idempotencyKey: `${campaign}:${offset}`, maxWaitMs: 12_000 });
      if (!response.ok) throw new Error(response.error);
      const ids: any[] = Array.isArray(response.data?.data) ? response.data.data : [];
      firstId ||= String(ids[0]?.id || "");
      await logCampaign(group.map((recipient, index) => ({ user_id: recipient.id || null, email: recipient.email, kind: campaign, status: "sent", provider_id: ids[index]?.id || null })));
      sent += group.length;
    } catch (error: any) {
      lastError = String(error?.message || error).slice(0, 300);
      await logCampaign(group.map((recipient) => ({ user_id: recipient.id || null, email: recipient.email, kind: campaign, status: "failed", error: String(error?.message || error).slice(0, 500) })));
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
