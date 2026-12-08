import { NextResponse } from "next/server";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS, GET",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, x-tubex-principal-pass",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store"
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: corsHeaders });
}

export async function GET() {
  return NextResponse.json(
    { success: true, service: "tubex-analytics-ingestion", methods: ["POST", "OPTIONS"] },
    { headers: corsHeaders }
  );
}

const ALLOWED = new Set([
  "extension_installed","extension_updated","extension_started","welcome_opened","welcome_completed",
  "youtube_opened","login_started","login_success","login_failed","module_opened",
  "search_submitted","search_performed","analysis_completed","ai_generation_completed","competitor_analysis",
  "pricing_viewed","upgrade_clicked","checkout_started","subscription_activated",
  "subscription_cancelled","subscription_expired","quota_warning","quota_exhausted",
  "upgrade_prompt_viewed","upgrade_prompt_clicked","ui_action","api_error","api_request_succeeded",
  "search_failed","analysis_failed","extension_uninstalled","module_closed","welcome_skipped",
  "session_started","extension_action","trend_search_completed","trend_search_failed","summary_viewed",
  "creator_workspace_opened","competitor_analysis_started","competitor_analysis_failed",
  // TubeX AI Chat (site e extensão): sem estes nomes os eventos do Chat eram descartados.
  "chat_opened","chat_message_sent","chat_response_received","ai_chat_opened","ai_chat_message_sent",
  "ai_message_sent","ai_response_received","thumbnail_generated"
]);

function cleanText(v: unknown, max=80) {
  return typeof v === "string" ? v.replace(/[^\w .:/-]/g, "").slice(0,max) : null;
}

type VerifiedGoogleProfile = {
  sub: string;
  /** E-mail para ligar a instalação à conta: o da conta principal (passe) ou o do Google. Pode faltar. */
  email: string | null;
  name: string | null;
  picture: string | null;
};

type Identity = { userId: string | null; google: VerifiedGoogleProfile | null };

// Cache por instância (Fluid reaproveita a instância): o mesmo token não é
// verificado de novo no Supabase/Google a cada lote. Chave = hash do token.
const identityCache = new Map<string, { at: number; ttl: number; value: Identity }>();
const IDENTITY_OK_TTL = 10 * 60_000;
const IDENTITY_FAIL_TTL = 2 * 60_000;

async function resolveIdentity(request: Request): Promise<Identity> {
  const bearer = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!bearer) return { userId: null, google: null };
  const key = createHash("sha256").update(bearer).digest("hex");
  const hit = identityCache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.value;
  const value = await resolveIdentityUncached(bearer);
  const ok = !!(value.userId || value.google);
  if (identityCache.size > 2000) identityCache.clear();
  identityCache.set(key, { at: Date.now(), ttl: ok ? IDENTITY_OK_TTL : IDENTITY_FAIL_TTL, value });
  return value;
}

async function resolveIdentityUncached(bearer: string): Promise<Identity> {

  // First accept a Supabase access token (web app session).
  const { data: authData } = await supabaseAdmin.auth.getUser(bearer);
  if (authData.user?.id) {
    // Both telemetry tables reference auth.users. The verified Auth UID is the
    // correct FK; looking it up in public.users can incorrectly discard it.
    return { userId: String(authData.user.id), google: null };
  }

  // The extension uses Chrome Identity. Verify the bearer directly with Google;
  // never trust an email or Google subject supplied in the JSON body.
  try {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${bearer}` }, cache: "no-store"
    });
    if (!r.ok) return { userId: null, google: null };
    const profile = await r.json();
    // [fix telemetria 2026-12-08] Antes exigia e-mail verificado. Canal de marca (conta de
    // marca do YouTube) vem do Google sem e-mail ou com e-mail técnico não verificado
    // (@pages.plusgoogle.com): todos os eventos da extensão de quem usa canal de marca levavam 401
    // e nunca era gravado (0 ações no admin, desinstalação sem registro). O token continua
    // conferido no Google (sub); o e-mail só serve para ligar a instalação à conta.
    if (!profile?.sub) return { userId: null, google: null };
    const rawEmail = typeof profile.email === "string" ? profile.email.trim().toLowerCase() : "";
    const email = rawEmail && (profile.email_verified === true || /@pages\.plusgoogle\.com$/.test(rawEmail)) ? rawEmail : null;
    return {
      // Extension identities are Google-verified and linked by install_id/email
      // in admin analytics. Do not copy a public.users ID into an auth.users FK:
      // legacy/profile rows may exist without a matching Auth user.
      userId: null,
      google: {
        sub: String(profile.sub),
        email,
        name: typeof profile.name === "string" ? profile.name.slice(0, 120) : null,
        picture: typeof profile.picture === "string" ? profile.picture.slice(0, 500) : null,
      }
    };
  } catch {
    return { userId: null, google: null };
  }
}

// Passe da conta principal (mesmo formato do backend da extensão, _auth.js): o canal de marca
// manda x-tubex-principal-pass e a instalação fica ligada ao e-mail principal (o do plano).
// Passe inválido/vencido é ignorado (fail-open: o evento é gravado do mesmo jeito).
const PASS_PREFIX = "tubex-ext-principal:";
function readPrincipalPass(request: Request): string | null {
  try {
    const raw = String(request.headers.get("x-tubex-principal-pass") || "").trim();
    const secret = String(process.env.TUBEX_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "");
    if (!raw || !secret) return null;
    const [payload, sig] = raw.split(".");
    if (!payload || !sig) return null;
    const expected = createHmac("sha256", secret).update(PASS_PREFIX + payload).digest("base64url");
    const a = Buffer.from(expected), b = Buffer.from(sig);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const e = String(data?.e || "").trim().toLowerCase();
    if (!e || /@pages\.plusgoogle\.com$/.test(e) || !(Number(data?.x) > Date.now())) return null;
    return e;
  } catch { return null; }
}

export async function POST(request: Request) {
  try {
    // Sem login (sem token) o evento nunca é gravado. Responde "aceito" sem
    // ler o corpo: as versões antigas da extensão limpam a fila e param de
    // reenviar o mesmo lote a cada minuto (era o maior consumo de CPU).
    const hasBearer = /^Bearer\s+\S+/i.test(request.headers.get("authorization") || "");
    if (!hasBearer) {
      return NextResponse.json({ success: true, accepted: 50, stored: 0 }, { headers: corsHeaders });
    }
    const identity = await resolveIdentity(request);
    if (!identity.userId && !identity.google) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: corsHeaders });
    }
    const body = await request.json();
    const events = Array.isArray(body?.events) ? body.events.slice(0,50) : [body];
    const userId = identity.userId;
    const rows = events.flatMap((e:any) => {
      const eventName = cleanText(e?.event_name,80);
      let installId = cleanText(e?.install_id,64);
      // Site (e versões antigas em cache) mandam "web-<id da conta>"; a coluna é uuid em produção
      // e recusava o lote inteiro. Guarda o id da conta e marca a origem como site.
      if (installId && installId.startsWith("web-")) {
        const webId = installId.slice(4);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(webId) || !userId || webId !== userId) return [];
        installId = webId;
      }
      if (!eventName || !ALLOWED.has(eventName) || !installId) return [];
      // A extensão mantém queued_at desde a ocorrência do evento; preservar
      // esse instante evita jogar lotes offline inteiros no dia da sincronização.
      const now = Date.now();
      const queuedAt = Number(e?.queued_at);
      const eventTime = Number.isSafeInteger(queuedAt) && queuedAt >= now - 400 * 86400000 && queuedAt <= now + 5 * 60000
        ? new Date(queuedAt).toISOString()
        : new Date(now).toISOString();
      const props = e?.properties && typeof e.properties === "object" ? e.properties : {};
      // Keep only low-risk, bounded metadata. Never accept raw query text, tokens or content.
      const safeProps = {
        version: cleanText(props.version,20),
        source: cleanText(props.source,40),
        action: cleanText(props.action,60),
        result_count: Number.isFinite(Number(props.result_count)) ? Math.max(0,Math.min(10000,Number(props.result_count))) : undefined,
        duration_ms: Number.isFinite(Number(props.duration_ms)) ? Math.max(0,Math.min(3600000,Number(props.duration_ms))) : undefined,
        error_code: cleanText(props.error_code,60),
        endpoint: cleanText(props.endpoint,100),
        method: cleanText(props.method,8),
        http_status: Number.isFinite(Number(props.http_status)) ? Math.max(0,Math.min(599,Number(props.http_status))) : undefined,
        plan: cleanText(props.plan,20),
        feature: cleanText(props.feature,50),
        reason: cleanText(props.reason,60),
        credits: Number.isFinite(Number(props.credits)) ? Math.max(0,Math.min(10000,Number(props.credits))) : undefined
      };
      return [{
        ...(typeof e?.event_id === "string" && /^[0-9a-f-]{36}$/i.test(e.event_id) ? { id: e.event_id } : {}),
        user_id: userId,
        install_id: installId,
        session_id: cleanText(e?.session_id,64),
        event_name: eventName,
        module: cleanText(e?.module,60),
        properties: safeProps,
        created_at: eventTime
      }];
    });
    if (!rows.length) return NextResponse.json({ success:true, accepted:0 }, { headers: corsHeaders });

    // Persist only Google identities verified server-side. Email is stored once per
    // extension installation, not duplicated into every telemetry event.
    // E-mail da instalação: conta principal (passe) > e-mail do Google. Sem nenhum dos dois,
    // os eventos são gravados assim mesmo, só não ficam ligados a um e-mail.
    const installEmail = identity.google ? (readPrincipalPass(request) || identity.google.email) : null;
    if (identity.google && installEmail) {
      const installIds = [...new Set(rows.map((row: any) => row.install_id).filter(Boolean))];
      if (installIds.length) {
        const versions = [...new Set(rows.map((row: any) => (row.properties as any)?.version).filter(Boolean))];
        const { error: installationError } = await supabaseAdmin
          .from("tubex_installations")
          .upsert(installIds.map((installId) => ({
            install_id: installId,
            google_sub: identity.google!.sub,
            email: installEmail,
            name: identity.google!.name,
            picture: identity.google!.picture,
            ...(userId ? { user_id: userId } : {}),
            extension_version: versions[0] || null,
            last_seen: new Date().toISOString(),
          })), { onConflict: "install_id", defaultToNull: false });
        if (installationError) {
          console.error("[TubeX analytics identity]", installationError.message);
          return NextResponse.json({ error:"identity_storage_unavailable" }, { status:503, headers:corsHeaders });
        }
      }
    }

    // Em upserts em lote, o PostgREST pode preencher colunas ausentes com NULL.
    // defaultToNull:false preserva o DEFAULT gen_random_uuid() do banco quando
    // eventos antigos da fila não possuem event_id.
    const { error } = await supabaseAdmin
      .from("tubex_events")
      .upsert(rows, {
        onConflict: "id",
        ignoreDuplicates: true,
        defaultToNull: false
      });
    if (error) {
      console.error("[TubeX analytics ingestion]",error.message);
      return NextResponse.json({ error:"analytics_unavailable" },{status:503, headers:corsHeaders});
    }
    return NextResponse.json({ success:true, accepted:rows.length }, { headers: corsHeaders });
  } catch {
    return NextResponse.json({ error:"invalid_event_payload" },{status:400, headers:corsHeaders});
  }
}
