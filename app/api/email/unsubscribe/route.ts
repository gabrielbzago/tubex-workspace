import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function readToken(value: string) {
  const [payload, signature] = value.split(".");
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!payload || !signature || !secret) return null;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(signature), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof data.userId === "string" && typeof data.email === "string" ? data : null;
  } catch { return null; }
}

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get("token") || "";
  if (!readToken(token)) return new NextResponse("Link inválido.", { status: 400 });
  return new NextResponse(`<!doctype html><html lang="pt-br"><meta charset="utf-8"><title>Preferências de e-mail TubeX</title><body style="font:16px Arial,sans-serif;max-width:560px;margin:60px auto;padding:24px;color:#18202e"><h1>Cancelar e-mails promocionais</h1><p>Confirme para não receber mais novidades e ofertas do TubeX.</p><form method="post"><input type="hidden" name="token" value="${token}"><button style="padding:12px 18px;background:#18202e;color:white;border:0;border-radius:8px">Cancelar inscrição</button></form></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const type = request.headers.get("content-type") || "";
  const token = type.includes("application/x-www-form-urlencoded")
    ? new URLSearchParams(await request.text()).get("token") || ""
    : new URL(request.url).searchParams.get("token") || "";
  const identity = readToken(token);
  if (!identity) return NextResponse.json({ error: "Link inválido." }, { status: 400 });
  const { error } = await supabaseAdmin.from("achievement_preferences").update({ marketing_enabled: false, updated_at: new Date().toISOString() }).eq("user_id", identity.userId);
  if (error) return NextResponse.json({ error: "Não foi possível atualizar sua preferência." }, { status: 500 });
  return new NextResponse("Você foi removido da lista de novidades e ofertas do TubeX.", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}
