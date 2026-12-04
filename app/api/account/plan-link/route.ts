import { NextResponse } from "next/server";
import { createHash, createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { getAuthenticatedUser } from "@/lib/tubex-backend";
import { linkedPlanEmails, lookupPlanByEmail, normalizeEmail, planRank } from "@/lib/tubex-plan";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getResendFromEmail } from "@/lib/resend-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * [fix plano 2026-12-04] "Assinei com outro e-mail".
 * Muita gente assina pela extensão com o e-mail do Chrome e entra no site com
 * outra conta Google: o site não achava a assinatura e mostrava FREE.
 * A pessoa informa o e-mail da compra, recebe um código NESSE e-mail e, ao
 * confirmar, o e-mail fica salvo em app_metadata.tubex_plan_emails da conta
 * (só o servidor grava app_metadata). lib/tubex-plan.ts passa a consultá-lo.
 * Sem tabela nova: o desafio vai assinado (HMAC) para o navegador.
 */

const CODE_TTL_MS = 15 * 60_000;
const MAX_LINKED = 5;
const sendLog = new Map<string, number[]>();
const attempts = new Map<string, number>();

const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
const isEmail = (v: string) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v) && v.length <= 160;

function secret() {
  return String(process.env.TUBEX_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "");
}
function sign(payload: string) {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}
function codeHash(code: string, userId: string, email: string) {
  return createHash("sha256").update(`${secret()}:${userId}:${email}:${code}`).digest("base64url");
}
function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function rateLimited(userId: string) {
  const now = Date.now();
  const recent = (sendLog.get(userId) || []).filter((t) => now - t < 60 * 60_000);
  if (recent.length && now - recent[recent.length - 1] < 45_000) return "Aguarde alguns segundos antes de pedir outro código.";
  if (recent.length >= 5) return "Muitos pedidos de código. Tente de novo em uma hora.";
  recent.push(now);
  sendLog.set(userId, recent);
  return "";
}

async function sendCode(to: string, code: string) {
  const apiKey = process.env.RESEND_API_KEY || "";
  const from = getResendFromEmail();
  if (!apiKey || !from) return false;
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:480px;margin:auto;padding:24px;color:#0d1526">
      <h2 style="margin:0 0 12px">Vincular sua assinatura TubeX</h2>
      <p>Alguém (provavelmente você) pediu para usar a assinatura deste e-mail em uma conta do site TubeX.</p>
      <p>Seu código:</p>
      <p style="font-size:30px;font-weight:800;letter-spacing:6px;margin:8px 0 16px">${code}</p>
      <p style="color:#5b6475;font-size:13px">Vale por 15 minutos. Se não foi você, ignore este e-mail: nada muda sem o código.</p>
    </div>`;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject: `TubeX — código ${code} para vincular sua assinatura`, html }),
    cache: "no-store",
  }).catch(() => null);
  return Boolean(response?.ok);
}

export async function GET(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return json({ error: "Sessão inválida." }, 401);
  return json({ linked: linkedPlanEmails(user) });
}

export async function POST(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return json({ error: "Sua sessão expirou. Entre novamente." }, 401);
  if (!secret()) return json({ error: "Vínculo indisponível no momento." }, 503);
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body?.email);
  if (!isEmail(email)) return json({ error: "Digite um e-mail válido." }, 400);
  const linked = linkedPlanEmails(user);

  if (body?.action === "send") {
    if (email === normalizeEmail(user.email)) return json({ error: "Esse já é o e-mail desta conta. Use o e-mail com que você pagou a assinatura." }, 400);
    if (linked.includes(email)) return json({ error: "Esse e-mail já está vinculado a esta conta." }, 400);
    if (linked.length >= MAX_LINKED) return json({ error: "Limite de e-mails vinculados atingido. Fale com o suporte." }, 400);
    const limited = rateLimited(user.id);
    if (limited) return json({ error: limited }, 429);
    // Só manda código quando existe plano pago nesse e-mail. A resposta é a mesma nos dois
    // casos para não revelar quem é assinante.
    const generic = { sent: true, message: `Se houver uma assinatura ativa em ${email}, enviamos um código para esse e-mail. Confira também o spam.` };
    const found = await lookupPlanByEmail(email).catch(() => null);
    if (!found || planRank(found.plan) === 0) return json({ ...generic, token: null });
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const exp = Date.now() + CODE_TTL_MS;
    const payload = Buffer.from(JSON.stringify({ u: user.id, e: email, h: codeHash(code, user.id, email), x: exp })).toString("base64url");
    const ok = await sendCode(email, code);
    if (!ok) return json({ error: "Não conseguimos enviar o código agora. Tente de novo em instantes." }, 502);
    return json({ ...generic, token: `${payload}.${sign(payload)}` });
  }

  if (body?.action === "verify") {
    const code = String(body?.code || "").replace(/\D/g, "");
    const token = String(body?.token || "");
    const [payload, signature] = token.split(".");
    // Sem token = o e-mail não tinha assinatura (nenhum código foi enviado).
    if (!payload || !signature || !safeEqual(sign(payload), signature)) return json({ error: "Código inválido ou expirado. Peça um novo código." }, 400);
    let data: any = null;
    try { data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch {}
    if (!data || data.u !== user.id || data.e !== email || Number(data.x) < Date.now()) return json({ error: "Código inválido ou expirado. Peça um novo código." }, 400);
    const tries = (attempts.get(signature) || 0) + 1;
    attempts.set(signature, tries);
    if (tries > 5) return json({ error: "Muitas tentativas. Peça um novo código." }, 429);
    if (code.length !== 6 || !safeEqual(codeHash(code, user.id, email), String(data.h))) return json({ error: "Código incorreto. Confira o e-mail e tente de novo." }, 400);

    const { data: fresh, error: readError } = await supabaseAdmin.auth.admin.getUserById(user.id);
    if (readError || !fresh?.user) return json({ error: "Não foi possível salvar agora. Tente de novo." }, 502);
    const current = linkedPlanEmails(fresh.user);
    const next = [...new Set([...current, email])].slice(0, MAX_LINKED);
    const { error } = await supabaseAdmin.auth.admin.updateUserById(user.id, {
      app_metadata: { ...(fresh.user.app_metadata || {}), tubex_plan_emails: next },
    });
    if (error) return json({ error: "Não foi possível salvar agora. Tente de novo." }, 502);
    attempts.delete(signature);
    const plan = await lookupPlanByEmail(email).catch(() => null);
    return json({ linked: next, plan: plan?.plan || null });
  }

  return json({ error: "Ação inválida." }, 400);
}
