import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { isTubeXOwner } from "@/lib/tubex-owner";
import { fetchAllPages } from "@/lib/tubex-paged";
import { createHmac } from "node:crypto";
import { getResendFromEmail } from "@/lib/resend-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function owner(request: Request) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return null;
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  return !error && data.user && await isTubeXOwner(data.user) ? data.user : null;
}

async function recipients() {
  const [auth, prefsResult] = await Promise.all([
    fetchAllPages((from, to) => supabaseAdmin.auth.admin.listUsers({ page: Math.floor(from / 1000) + 1, perPage: 1000 }).then(({ data, error }) => ({ data: data?.users as any[] || null, error: error ? { message: error.message } : null })), { maxRows: 50_000 }),
    fetchAllPages((from, to) => supabaseAdmin.from("achievement_preferences").select("user_id,email_enabled,marketing_enabled").range(from, to)),
  ]);
  const optedIn = new Map((prefsResult.rows || []).map((row: any) => [String(row.user_id), row.marketing_enabled === true]));
  return auth.rows.filter((user: any) => user.email && optedIn.get(String(user.id)) === true)
    .map((user: any) => ({ id: String(user.id), email: String(user.email).trim().toLowerCase(), name: String(user.user_metadata?.full_name || user.user_metadata?.name || user.email.split("@")[0]) }))
    .filter((user: any, index: number, all: any[]) => all.findIndex((candidate) => candidate.email === user.email) === index);
}

export async function GET(request: Request) {
  if (!await owner(request)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const [list, logs] = await Promise.all([
    recipients(),
    supabaseAdmin.from("achievement_email_logs").select("id,email,kind,status,created_at,error").like("kind", "campaign:%").order("created_at", { ascending: false }).limit(30),
  ]);
  return NextResponse.json({ recipients: list.length, recent: logs.data || [], emailReady: Boolean(process.env.RESEND_API_KEY && getResendFromEmail()) }, { headers: { "Cache-Control": "private, no-store" } });
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] || char));
function unsubscribeUrl(userId: string, email: string) {
  const payload = Buffer.from(JSON.stringify({ userId, email })).toString("base64url");
  const signature = createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY || "").update(payload).digest("base64url");
  return `${process.env.NEXT_PUBLIC_APP_URL || "https://tubex.app.br"}/api/email/unsubscribe?token=${payload}.${signature}`;
}

export async function POST(request: Request) {
  const admin = await owner(request);
  if (!admin) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const apiKey = process.env.RESEND_API_KEY || "";
  const from = getResendFromEmail();
  if (!apiKey || !from) return NextResponse.json({ error: "Configure RESEND_API_KEY e RESEND_FROM_EMAIL." }, { status: 503 });
  const body = await request.json().catch(() => ({}));
  const subject = String(body.subject || "").trim().slice(0, 160);
  const content = String(body.content || "").trim().slice(0, 12_000);
  if (subject.length < 3 || content.length < 5) return NextResponse.json({ error: "Informe um assunto e uma mensagem válida." }, { status: 400 });
  const list = await recipients();
  const campaign = `campaign:${crypto.randomUUID()}`;
  let sent = 0, failed = 0;
  for (let offset = 0; offset < list.length; offset += 100) {
    const group = list.slice(offset, offset + 100);
    const batch = group.map((recipient) => ({
      from, to: [recipient.email], subject,
      headers: { "List-Unsubscribe": `<${unsubscribeUrl(recipient.id, recipient.email)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      html: `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;padding:28px;color:#171923;line-height:1.6"><div style="background:#171923;color:#f5c84c;padding:18px 22px;border-radius:12px;font-size:22px;font-weight:800">TubeX</div><p>Olá, ${escapeHtml(recipient.name)}!</p><div>${escapeHtml(content).replace(/\n/g, "<br>")}</div><p style="margin-top:28px;font-size:12px;color:#697386">Você recebe este comunicado porque ativou novidades por e-mail nas preferências do TubeX. <a href="${unsubscribeUrl(recipient.id, recipient.email)}">Cancelar inscrição</a>.</p></div>`,
    }));
    try {
      // Um destinatário por mensagem evita expor os e-mails uns aos outros.
      const response = await fetch("https://api.resend.com/emails/batch", { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": `${campaign}:${offset}` }, body: JSON.stringify(batch) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result?.message || `resend_http_${response.status}`);
      const ids: any[] = Array.isArray(result?.data) ? result.data : [];
      await supabaseAdmin.from("achievement_email_logs").insert(group.map((recipient, index) => ({ user_id: recipient.id, email: recipient.email, kind: campaign, status: "sent", provider_id: ids[index]?.id || null })));
      sent += group.length;
    } catch (error: any) {
      await supabaseAdmin.from("achievement_email_logs").insert(group.map((recipient) => ({ user_id: recipient.id, email: recipient.email, kind: campaign, status: "failed", error: String(error?.message || error).slice(0, 500) })));
      failed += group.length;
    }
  }
  return NextResponse.json({ success: true, recipients: list.length, sent, failed });
}
