import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { HISTORY_SOURCES, saoPauloDate, sendPendingCelebrations, unlockAchievements, updateGoals, type ChannelMetrics } from "@/lib/tubex-achievements";
import { CHANNEL_METRICS } from "@/lib/tubex-milestones";

/**
 * Conquistas para a extensão TubeX (v4.4.46+), no MESMO banco das conquistas do site:
 * achievement_catalog, creator_channel_profiles, channel_metric_history, user_achievements,
 * achievement_goals e achievement_email_logs.
 *
 * A extensão não tem a sessão do Supabase, só o token Google do criador (mesmo padrão de
 * /api/affiliate/extension-code). Identidade: e-mail verificado do Google -> usuário do Auth.
 * Canal: channels?mine=true com o mesmo token (o canal tem que ser da pessoa).
 *
 * Além dos marcos do site, calcula o selo "Top X% de criadores" por views da semana, contra a
 * amostra de canais públicos que o TubeX já acompanha (tubex_channel_view_snapshots, na mesma
 * faixa de inscritos). Só mostra percentil com 10+ canais na faixa.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", "Cache-Control": "no-store" };
const json = (body: any, status = 200) => NextResponse.json(body, { status, headers: cors });
export async function OPTIONS() { return new NextResponse(null, { status: 204, headers: cors }); }

const BANDS = [
  { key: "Iniciante", min: 0, max: 999 },
  { key: "Em crescimento", min: 1000, max: 4999 },
  { key: "Intermediário", min: 5000, max: 9999 },
  { key: "Consolidado", min: 10000, max: 49999 },
  { key: "Avançado", min: 50000, max: 99999 },
  { key: "Grande", min: 100000, max: 499999 },
  { key: "Referência", min: 500000, max: 999999 },
  { key: "Elite", min: 1000000, max: Number.MAX_SAFE_INTEGER },
];

// A extensão foi desenhada para uma lista curta. Com o catálogo ampliado, ela recebe os marcos
// clássicos de sempre mais os dois últimos alcançados e os dois próximos de cada métrica.
const CLASSIC = new Set(["subs_100", "subs_500", "subs_1000", "subs_5000", "subs_10000", "subs_50000", "subs_100000", "views_1000", "views_10000", "views_100000", "views_1000000", "videos_10", "videos_50", "videos_100", "videos_500"]);
function shortList<T extends { code: string; metric: string; threshold: number; unlocked: boolean }>(items: T[]) {
  const keep = new Set<string>();
  for (const metric of CHANNEL_METRICS) {
    const own = items.filter((item) => item.metric === metric).sort((a, b) => a.threshold - b.threshold);
    [...own.filter((item) => item.unlocked).slice(-2), ...own.filter((item) => !item.unlocked).slice(0, 2)].forEach((item) => keep.add(item.code));
  }
  return items.filter((item) => !CHANNEL_METRICS.includes(item.metric as any) || CLASSIC.has(item.code) || keep.has(item.code));
}

// Usuário do Supabase Auth pelo e-mail. Usa a função SQL (migração 20261201) e,
// se ela ainda não existir, procura nas páginas do Auth.
const userCache = new Map<string, { id: string; at: number }>();
async function authUserIdByEmail(email: string): Promise<string | null> {
  const hit = userCache.get(email);
  if (hit && Date.now() - hit.at < 3600_000) return hit.id;
  let id: string | null = null;
  const rpc = await supabaseAdmin.rpc("tubex_auth_user_id_by_email", { p_email: email });
  if (!rpc.error && rpc.data) id = String(rpc.data);
  if (!id && rpc.error) {
    for (let page = 1; page <= 30 && !id; page++) {
      const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) break;
      const users = data?.users || [];
      const found = users.find((u: any) => String(u.email || "").toLowerCase() === email);
      if (found) id = found.id;
      if (users.length < 1000) break;
    }
  }
  if (id) userCache.set(email, { id, at: Date.now() });
  return id;
}

async function googleJson(url: string, token: string) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

// Views da semana (último snapshot - snapshot de 7 dias antes) de cada canal da amostra.
async function weeklyCohort(channelId: string, subscribers: number, myWeeklyViews: number | null) {
  const band = BANDS.find((b) => subscribers >= b.min && subscribers <= b.max) || BANDS[0];
  let latest = "";
  let rowsNow: any[] = [];
  for (const off of [0, 1, 2]) {
    const day = saoPauloDate(off);
    const { data } = await supabaseAdmin.from("tubex_channel_view_snapshots").select("channel_id,total_views,subscriber_count")
      .eq("snapshot_date", day).gte("subscriber_count", band.min).lte("subscriber_count", band.max).limit(3000);
    if (data && data.length) { latest = day; rowsNow = data; break; }
  }
  if (!latest) return { band: band.key, band_min: band.min, band_max: band.max, sample_size: 0, percentile: null, top_pct: null, weekly_views: myWeeklyViews, source: "tubex_public_channel_sample" };
  const before = new Date(new Date(latest + "T12:00:00Z").getTime() - 7 * 86400000).toISOString().slice(0, 10);
  const ids = rowsNow.map((r) => r.channel_id).filter((id) => id !== channelId);
  const prev = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 500) {
    const { data } = await supabaseAdmin.from("tubex_channel_view_snapshots").select("channel_id,total_views").eq("snapshot_date", before).in("channel_id", ids.slice(i, i + 500));
    for (const r of data || []) prev.set(r.channel_id, Number(r.total_views || 0));
  }
  const values = rowsNow.filter((r) => r.channel_id !== channelId && prev.has(r.channel_id))
    .map((r) => Number(r.total_views || 0) - (prev.get(r.channel_id) || 0)).filter((v) => v >= 0);
  const enough = values.length >= 10 && myWeeklyViews != null;
  const below = enough ? values.filter((v) => v < (myWeeklyViews as number)).length : 0;
  const percentile = enough ? Math.round((below / values.length) * 100) : null;
  return {
    band: band.key, band_min: band.min, band_max: band.max, sample_size: values.length,
    percentile, top_pct: percentile == null ? null : Math.max(1, 100 - percentile),
    weekly_views: myWeeklyViews, week_end: latest, source: "tubex_public_channel_sample",
    disclaimer: "Amostra de canais públicos acompanhados pelo TubeX; não representa todos os canais do YouTube.",
  };
}

// Views dos últimos 7 dias fechados do próprio canal (YouTube Analytics com o token do criador).
async function myWeeklyViews(token: string) {
  const end = new Date(Date.now() - 86400000); const start = new Date(end.getTime() - 6 * 86400000);
  const u = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
  u.searchParams.set("ids", "channel==MINE"); u.searchParams.set("metrics", "views");
  u.searchParams.set("startDate", start.toISOString().slice(0, 10)); u.searchParams.set("endDate", end.toISOString().slice(0, 10));
  const r = await googleJson(u.toString(), token);
  if (!r.ok) return null;
  return Number(r.data?.rows?.[0]?.[0] || 0);
}

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const token = String(body?.googleAccessToken || "").trim();
    if (!token) return json({ success: false, error: "google_auth_required" }, 401);

    const who = await googleJson("https://www.googleapis.com/oauth2/v3/userinfo", token);
    if (!who.ok) return json({ success: false, error: "google_auth_required" }, 401);
    const email = String(who.data?.email || "").trim().toLowerCase();
    if (!email || who.data?.email_verified !== true) return json({ success: false, error: "google_email_unverified" }, 403);

    const userId = await authUserIdByEmail(email);
    if (!userId) return json({ success: false, error: "site_account_required" }, 409);

    const ch = await googleJson("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true", token);
    if (!ch.ok) return json({ success: false, error: ch.data?.error?.message || "youtube_channel_fetch_failed" }, ch.status === 401 ? 401 : 502);
    const channel = (ch.data?.items || [])[0];
    if (!channel?.id) return json({ success: false, error: "own_channel_required" }, 404);

    const stats = channel.statistics || {};
    const metrics: Record<string, number> = {
      subscriber_count: Math.max(0, Number(stats.subscriberCount || 0)),
      total_views: Math.max(0, Number(stats.viewCount || 0)),
      video_count: Math.max(0, Number(stats.videoCount || 0)),
    };
    const snapshotDate = saoPauloDate();
    const profile = {
      user_id: userId, channel_id: channel.id,
      channel_title: String(channel.snippet?.title || "Canal").slice(0, 200),
      channel_thumbnail: channel.snippet?.thumbnails?.high?.url || channel.snippet?.thumbnails?.medium?.url || null,
      ...metrics, last_synced_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };

    // Mesmas gravações do "Atualizar meu canal" do site.
    const { error: pErr } = await supabaseAdmin.from("creator_channel_profiles").upsert(profile, { onConflict: "user_id" });
    if (pErr) return json({ success: false, error: `profile_save_failed: ${pErr.message}` }, 500);
    const known: ChannelMetrics = { subscriber_count: metrics.subscriber_count, total_views: metrics.total_views, video_count: metrics.video_count };
    const historyRow = { user_id: userId, channel_id: channel.id, snapshot_date: snapshotDate, ...known, source: HISTORY_SOURCES.extension };
    if (stats.subscriberCount === undefined) delete known.subscriber_count; // inscritos ocultos

    // Comparação semanal com outros criadores da mesma faixa.
    const weekly = await myWeeklyViews(token).catch(() => null);
    const cohort = await weeklyCohort(channel.id, metrics.subscriber_count, weekly).catch(() => null);
    if (cohort?.top_pct != null) metrics.weekly_top_pct_inv = 100 - cohort.top_pct; // maior = melhor (para os limiares do catálogo)
    const audit = body?.audit && Number.isFinite(Number(body.audit.score)) ? Math.max(0, Math.min(100, Math.round(Number(body.audit.score)))) : null;
    if (audit != null) metrics.channel_audit_score = audit;

    // As conquistas vêm antes do histórico do dia: a comparação usa o último valor guardado.
    const { celebrated } = await unlockAchievements({
      userId, email, channelId: channel.id, metrics: known, source: "tubex_extension",
      extras: {
        ...(cohort?.top_pct != null ? { weekly_top_pct_inv: { value: metrics.weekly_top_pct_inv, achievedValue: Number(cohort.weekly_views || 0), evidence: { top_pct: cohort.top_pct, weekly_views: cohort.weekly_views, band: cohort.band, sample_size: cohort.sample_size, week_end: cohort.week_end } } } : {}),
        ...(audit != null ? { channel_audit_score: { value: audit, evidence: { audit_days: Number(body.audit.days) || null, audit_date: String(body.audit.date || "") } } } : {}),
      },
    });
    const { error: hErr } = await supabaseAdmin.from("channel_metric_history").upsert(historyRow, { onConflict: "user_id,channel_id,snapshot_date" });
    if (hErr) console.warn("[TubeX achievements ext] history", hErr.message);
    await updateGoals(userId, channel.id, known);
    if (celebrated.length) await sendPendingCelebrations({ userId, channelId: channel.id, urgentOnly: true }).catch((error) => console.warn("[TubeX achievements ext] email", error.message));

    const { data: catalog, error: cErr } = await supabaseAdmin.from("achievement_catalog").select("*").eq("active", true).order("category").order("threshold");
    if (cErr) return json({ success: false, error: `catalog_read_failed: ${cErr.message}` }, 500);
    const { data: unlockedRows } = await supabaseAdmin.from("user_achievements").select("achievement_code,unlocked_at,achieved_value,evidence").eq("user_id", userId).eq("channel_id", channel.id);
    const um = new Map((unlockedRows || []).map((r: any) => [r.achievement_code, r]));
    const achievements = (catalog || []).map((a: any) => {
      const u: any = um.get(a.code);
      const cur = a.metric in metrics ? Number(metrics[a.metric] || 0) : 0;
      return {
        code: a.code, title: a.title, description: a.description, category: a.category, metric: a.metric, threshold: Number(a.threshold),
        tier: a.tier, points: a.points, unlocked: !!u, unlocked_at: u?.unlocked_at || null, achieved_value: u?.achieved_value ?? null, evidence: u?.evidence || null,
        progress: Math.min(100, Math.round((cur / Math.max(1, Number(a.threshold))) * 100)),
      };
    });
    const points = achievements.filter((a) => a.unlocked).reduce((s, a) => s + Number(a.points || 0), 0);

    return json({
      success: true,
      channel: { id: channel.id, title: profile.channel_title, thumbnail: profile.channel_thumbnail, ...metrics },
      cohort, achievements: shortList(achievements), points,
      newlyUnlocked: celebrated.map((a) => ({ code: a.code, title: a.title, tier: a.tier })),
      syncedAt: profile.last_synced_at,
    });
  } catch (error: any) {
    console.error("[TubeX achievements ext]", error);
    return json({ success: false, error: error?.message || "achievements_failed" }, 500);
  }
}
