import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { isTubeXOwner } from "@/lib/tubex-owner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Feedback dos usuários (08/12/2026).
 *  - POST (público, CORS *): extensão ("rating": nota 1-5 + comentário) e
 *    página /tchau ("uninstall": motivos + comentário).
 *  - GET (só Owner, token Supabase): lista para o painel admin.
 * Tabela: public.tubex_feedback (supabase/tubex-feedback-20261208.sql).
 * Nunca bloqueia nada da extensão: se o banco falhar, responde ok:false e
 * a extensão só mostra "tente de novo".
 */

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
};

const UNINSTALL_REASONS: Record<string, string> = {
  not_useful: "Não achei útil para o meu canal",
  hard_to_use: "Difícil de usar ou confuso",
  bugs: "Deu erro ou não funcionou",
  slow: "Deixou o YouTube lento ou pesado",
  price: "Achei caro / limites do plano Free",
  other_tool: "Vou usar outra ferramenta",
  temporary: "Só estou reinstalando / troca de PC",
  other: "Outro motivo",
};

const PLANS = new Set(["free", "start", "member", "pro", "expert", "owner", "agency"]);

const clean = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max) : "";

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

async function verifiedGoogleEmail(request: Request): Promise<string | null> {
  const bearer = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!bearer) return null;
  // Site: sessão Supabase. Extensão: token Google.
  try {
    const { data } = await supabaseAdmin.auth.getUser(bearer);
    if (data?.user?.email) return String(data.user.email).trim().toLowerCase();
  } catch {}
  try {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${bearer}` }, cache: "no-store",
    });
    if (!r.ok) return null;
    const p = await r.json();
    return p?.email && p.email_verified === true ? String(p.email).trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  try {
    const raw = await request.text();
    if (raw.length > 12_000) return NextResponse.json({ ok: false, error: "too_large" }, { status: 413, headers: corsHeaders });
    let body: any = {};
    try { body = JSON.parse(raw || "{}"); } catch { body = {}; }

    // Campo isca: robôs preenchem, pessoas não veem.
    if (clean(body.website, 200)) return NextResponse.json({ ok: true }, { headers: corsHeaders });

    const kind = body.kind === "uninstall" ? "uninstall" : body.kind === "rating" ? "rating" : "";
    if (!kind) return NextResponse.json({ ok: false, error: "invalid_kind" }, { status: 400, headers: corsHeaders });

    const ratingNum = Math.round(Number(body.rating));
    const rating = ratingNum >= 1 && ratingNum <= 5 ? ratingNum : null;
    const reasons = (Array.isArray(body.reasons) ? body.reasons : [])
      .map((r: unknown) => clean(r, 40))
      .filter((r: string) => r in UNINSTALL_REASONS)
      .slice(0, 8);
    const comment = clean(body.comment, 2000);
    if (kind === "rating" && !rating) return NextResponse.json({ ok: false, error: "rating_required" }, { status: 400, headers: corsHeaders });
    if (kind === "uninstall" && !reasons.length && !comment) return NextResponse.json({ ok: false, error: "empty" }, { status: 400, headers: corsHeaders });

    const installId = clean(body.installId, 64).replace(/[^\w.:-]/g, "");
    const version = clean(body.version, 20).replace(/[^\w.-]/g, "");
    const planRaw = clean(body.plan, 20).toLowerCase();
    const plan = PLANS.has(planRaw) ? planRaw : planRaw ? "outro" : null;
    // version "site" = enviado pelo painel do site.
    const claimedEmail = clean(body.email, 200).toLowerCase();
    const verifiedEmail = await verifiedGoogleEmail(request);
    const email = verifiedEmail || (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(claimedEmail) ? claimedEmail : null);

    // Limite simples contra repetição: 6 envios por instalação a cada hora.
    if (installId) {
      const { count } = await supabaseAdmin.from("tubex_feedback").select("id", { count: "exact", head: true })
        .eq("install_id", installId).gte("created_at", new Date(Date.now() - 3_600_000).toISOString());
      if ((count || 0) >= 6) return NextResponse.json({ ok: true, throttled: true }, { headers: corsHeaders });
    }

    const { error } = await supabaseAdmin.from("tubex_feedback").insert({
      id: randomUUID(),
      kind,
      rating,
      reasons,
      comment: comment || null,
      email,
      email_verified: Boolean(verifiedEmail),
      plan,
      version: version || null,
      install_id: installId || null,
      page: clean(body.page, 300) || null,
      user_agent: clean(request.headers.get("user-agent"), 300) || null,
    });
    if (error) {
      console.warn("[TubeX feedback] insert:", error.message);
      return NextResponse.json({ ok: false, error: "store_failed" }, { status: 200, headers: corsHeaders });
    }
    return NextResponse.json({ ok: true }, { headers: corsHeaders });
  } catch (error: any) {
    console.warn("[TubeX feedback]", error?.message || error);
    return NextResponse.json({ ok: false, error: "internal" }, { status: 200, headers: corsHeaders });
  }
}

export async function GET(request: Request) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const { data: auth, error: authError } = await supabaseAdmin.auth.getUser(token);
  if (authError || !auth.user || !(await isTubeXOwner(auth.user))) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const url = new URL(request.url);
  const days = Math.max(1, Math.min(365, Number(url.searchParams.get("days")) || 90));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data, error } = await supabaseAdmin.from("tubex_feedback")
    .select("id,created_at,kind,rating,reasons,comment,email,email_verified,plan,version,install_id,page")
    .gte("created_at", since).order("created_at", { ascending: false }).limit(1000);
  if (error) {
    const missing = /relation|does not exist|schema cache/i.test(error.message);
    return NextResponse.json({ error: missing ? "table_missing" : error.message, rows: [] }, { status: 200 });
  }
  return NextResponse.json({ rows: data || [], days, reasons: UNINSTALL_REASONS }, { headers: { "Cache-Control": "private, no-store" } });
}
