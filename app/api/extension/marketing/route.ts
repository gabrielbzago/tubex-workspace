import { NextResponse } from "next/server";
import { getMarketingConsent, setMarketingConsent } from "@/lib/tubex-marketing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Aceite de "dicas e novidades" vindo da extensão (08/12/2026).
 * A extensão manda o token Google; o e-mail é o verificado pelo Google, nunca
 * o do corpo. GET = status; POST {marketing_enabled} = grava (site + extensão).
 */
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

async function googleEmail(request: Request): Promise<string | null> {
  const bearer = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!bearer) return null;
  try {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: `Bearer ${bearer}` }, cache: "no-store" });
    if (!r.ok) return null;
    const p = await r.json();
    return p?.email && p.email_verified === true ? String(p.email).trim().toLowerCase() : null;
  } catch { return null; }
}

export async function GET(request: Request) {
  const email = await googleEmail(request);
  if (!email) return NextResponse.json({ ok: false, error: "auth_required" }, { status: 200, headers: corsHeaders });
  try {
    const status = await getMarketingConsent({ email });
    return NextResponse.json({ ok: true, marketing_enabled: status }, { headers: corsHeaders });
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: "unavailable" }, { status: 200, headers: corsHeaders });
  }
}

export async function POST(request: Request) {
  const email = await googleEmail(request);
  if (!email) return NextResponse.json({ ok: false, error: "auth_required" }, { status: 200, headers: corsHeaders });
  const body = await request.json().catch(() => ({}));
  try {
    const result = await setMarketingConsent({ email, enabled: body?.marketing_enabled === true, source: "extension" });
    return NextResponse.json({ ok: result.ok }, { headers: corsHeaders });
  } catch {
    return NextResponse.json({ ok: false, error: "unavailable" }, { status: 200, headers: corsHeaders });
  }
}
