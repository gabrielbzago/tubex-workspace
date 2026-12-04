import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getAuthenticatedUser } from "@/lib/tubex-backend";
import { linkedPlanEmails, normalizeEmail } from "@/lib/tubex-plan";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * [fix canal de marca 2026-12-04] Canais de marca herdam o plano do e-mail principal,
 * a mesma regra da extensão (v4.4.63).
 *
 * Quem entra no site escolhendo um canal de marca no login Google vira outra conta no
 * Supabase, com um e-mail técnico (...@pages.plusgoogle.com) sem assinatura. Então:
 * - GET: a conta principal (e-mail normal) recebe um "passe" assinado (HMAC), só em
 *   cookie HttpOnly (nunca no corpo da resposta nem no localStorage). Ele prova que esta conta principal entrou neste navegador.
 * - POST: a conta de canal de marca chega com o cookie do passe. O servidor confere e vincula o e-mail
 *   principal em app_metadata.tubex_plan_emails (o mesmo campo do "assinei com outro
 *   e-mail"). Daí o plano e o owner do e-mail principal valem para o canal de marca.
 * Só o servidor grava app_metadata, e o passe só vale se foi assinado por este servidor.
 */

const TICKET_TTL_MS = 90 * 24 * 60 * 60_000;
const MAX_LINKED = 5;
const PREFIX = "tubex-principal:";
const COOKIE = "tubex_principal";

const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
// Canal de marca: e-mail técnico @pages.plusgoogle.com ou conta sem e-mail (o Google
// pode não mandar e-mail para conta de marca).
const isBrandEmail = (email: string) => !email.includes("@") || /@pages\.plusgoogle\.com$/i.test(email);

function secret() {
  return String(process.env.TUBEX_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "");
}
function sign(payload: string) {
  return createHmac("sha256", secret()).update(PREFIX + payload).digest("base64url");
}
function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function GET(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return json({ error: "Sessão inválida." }, 401);
  const email = normalizeEmail(user.email);
  // Só a conta principal (e-mail normal) emite passe.
  if (!secret() || !email || isBrandEmail(email)) return json({ ok: false });
  const payload = Buffer.from(JSON.stringify({ u: user.id, e: email, x: Date.now() + TICKET_TTL_MS })).toString("base64url");
  const ticket = `${payload}.${sign(payload)}`;
  // [owner 2026-12-04] O passe fica só no cookie HttpOnly: não vai no corpo, então o
  // JavaScript da página (e qualquer script injetado) não consegue lê-lo.
  const res = json({ ok: true, email });
  // Cookie HttpOnly, válido em tubexai.com.br e www.tubexai.com.br.
  const host = String(request.headers.get("host") || "").toLowerCase().split(":")[0];
  const domain = host.endsWith("tubexai.com.br") ? "; Domain=.tubexai.com.br" : "";
  res.headers.append("Set-Cookie", `${COOKIE}=${ticket}; Path=/; Max-Age=${Math.floor(TICKET_TTL_MS / 1000)}; HttpOnly; Secure; SameSite=Lax${domain}`);
  return res;
}

function cookieTicket(request: Request) {
  const raw = String(request.headers.get("cookie") || "");
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return "";
}

export async function POST(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return json({ error: "Sessão inválida." }, 401);
  if (!secret()) return json({ linked: false });
  const own = normalizeEmail(user.email);
  if (!isBrandEmail(own)) return json({ linked: false, reason: "not_brand" });

  // [owner 2026-12-04] Só o passe do cookie HttpOnly vale; body.ticket é ignorado.
  const ticketStr = cookieTicket(request);
  if (!ticketStr) return json({ linked: false, reason: "no_ticket" });
  const [payload, signature] = ticketStr.split(".");
  if (!payload || !signature || !safeEqual(sign(payload), signature)) return json({ linked: false, reason: "invalid" }, 400);
  let data: any = null;
  try { data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); } catch {}
  const principal = normalizeEmail(data?.e);
  if (!principal || isBrandEmail(principal) || Number(data?.x) < Date.now()) return json({ linked: false, reason: "expired" }, 400);
  if (data?.u === user.id) return json({ linked: false, reason: "same_account" });

  const { data: fresh, error: readError } = await supabaseAdmin.auth.admin.getUserById(user.id);
  if (readError || !fresh?.user) return json({ linked: false, reason: "read_failed" }, 502);
  const current = linkedPlanEmails(fresh.user);
  if (current.includes(principal)) return json({ linked: true, changed: false, email: principal });
  // O principal mais recente vem primeiro; mantém no máximo 5 e-mails.
  const next = [principal, ...current.filter(e => e !== principal)].slice(0, MAX_LINKED);
  const { error } = await supabaseAdmin.auth.admin.updateUserById(user.id, {
    app_metadata: { ...(fresh.user.app_metadata || {}), tubex_plan_emails: next, tubex_principal_user_id: String(data.u || "") },
  });
  if (error) return json({ linked: false, reason: "save_failed" }, 502);
  return json({ linked: true, changed: true, email: principal });
}
