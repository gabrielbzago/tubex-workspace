import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { getAuthenticatedUser } from "@/lib/tubex-backend";
import { ensureMilestoneCatalog, HISTORY_SOURCES, saoPauloDate, sendPendingCelebrations, unlockAchievements, updateGoals, type ChannelMetrics } from "@/lib/tubex-achievements";
import { getMarketingConsent, setMarketingConsent } from "@/lib/tubex-marketing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function jsonError(message: string, status = 400) {
  return NextResponse.json({ success: false, error: message }, { status });
}

export async function GET(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return jsonError("unauthorized", 401);

  const { data: profile, error: profileError } = await supabaseAdmin
    .from("creator_channel_profiles").select("*").eq("user_id", user.id).maybeSingle();
  if (profileError) return jsonError(`profile_read_failed: ${profileError.message}`, 500);

  // Se o catálogo não puder ser completado agora, a tela abre com os marcos que já existem.
  await ensureMilestoneCatalog().catch((error) => console.warn("[TubeX achievements]", error.message));

  const channelId = profile?.channel_id || "";
  const [catalogResult, unlockedResult, historyResult, goalsResult, preferencesResult] = await Promise.all([
    supabaseAdmin.from("achievement_catalog").select("*").eq("active", true).order("category").order("threshold"),
    channelId ? supabaseAdmin.from("user_achievements").select("achievement_code,unlocked_at,achieved_value,evidence").eq("user_id", user.id).eq("channel_id", channelId).order("unlocked_at", { ascending: false }) : Promise.resolve({ data: [], error: null }),
    channelId ? supabaseAdmin.from("channel_metric_history").select("snapshot_date,subscriber_count,total_views,video_count").eq("user_id", user.id).eq("channel_id", channelId).order("snapshot_date", { ascending: false }).limit(60) : Promise.resolve({ data: [], error: null }),
    channelId ? supabaseAdmin.from("achievement_goals").select("*").eq("user_id", user.id).eq("channel_id", channelId).order("created_at", { ascending: false }) : Promise.resolve({ data: [], error: null }),
    supabaseAdmin.from("achievement_preferences").select("*").eq("user_id", user.id).maybeSingle(),
  ]);
  const failed = [catalogResult, unlockedResult, historyResult, goalsResult, preferencesResult].find((result: any) => result?.error);
  if (failed?.error) return jsonError(`achievement_read_failed: ${failed.error.message}`, 500);

  const metrics = profile ? {
    subscriber_count: Number(profile.subscriber_count || 0),
    total_views: Number(profile.total_views || 0),
    video_count: Number(profile.video_count || 0),
    channel_title: profile.channel_title,
    channel_thumbnail: profile.channel_thumbnail,
    last_synced_at: profile.last_synced_at,
  } : null;

  let cohort: any = null;
  if (profile?.subscriber_count !== undefined) {
    try {
      const today = saoPauloDate();
      const { data: sample } = await supabaseAdmin
        .from("tubex_channel_view_snapshots")
        .select("channel_id,subscriber_count")
        .eq("snapshot_date", today)
        .limit(2000);
      const bands = [
        { key: "Iniciante", min: 0, max: 999 },
        { key: "Em crescimento", min: 1000, max: 4999 },
        { key: "Intermediário", min: 5000, max: 9999 },
        { key: "Consolidado", min: 10000, max: 49999 },
        { key: "Avançado", min: 50000, max: 99999 },
        { key: "Grande", min: 100000, max: 499999 },
        { key: "Referência", min: 500000, max: 999999 },
        { key: "Elite", min: 1000000, max: Number.MAX_SAFE_INTEGER },
      ];
      const currentSubs = Number(profile.subscriber_count || 0);
      const band = bands.find(item => currentSubs >= item.min && currentSubs <= item.max) || bands[0];
      const cohortValues = (sample || [])
        .filter((item: any) => item.channel_id !== profile.channel_id)
        .map((item: any) => Number(item.subscriber_count || 0))
        .filter((value: number) => value >= band.min && value <= band.max);
      const belowOrEqual = cohortValues.filter((value: number) => value <= currentSubs).length;
      cohort = {
        band: band.key,
        sample_size: cohortValues.length,
        percentile: cohortValues.length >= 10 ? Math.round((belowOrEqual / cohortValues.length) * 100) : null,
        source: "tubex_public_channel_sample",
        disclaimer: "Amostra de canais públicos acompanhados pelo TubeX; não representa todos os canais do YouTube.",
      };
    } catch {
      cohort = null;
    }
  }

  const unlocked = unlockedResult.data || [];
  const unlockedMap = new Map(unlocked.map((item: any) => [item.achievement_code, item]));
  const achievements = (catalogResult.data || []).map((item: any) => ({
    ...item,
    unlocked: unlockedMap.has(item.code),
    unlocked_at: (unlockedMap.get(item.code) as any)?.unlocked_at || null,
    achieved_value: (unlockedMap.get(item.code) as any)?.achieved_value ?? null,
    evidence: (unlockedMap.get(item.code) as any)?.evidence || null,
    progress: metrics ? Math.min(100, Math.round((Number(metrics[item.metric as keyof typeof metrics] || 0) / Math.max(1, Number(item.threshold))) * 100)) : 0,
    current_value: metrics ? Number(metrics[item.metric as keyof typeof metrics] || 0) : 0,
  }));

  // Aceite de novidades sincronizado com a extensão (mesmo e-mail).
  let syncedMarketing = (preferencesResult.data as any)?.marketing_enabled === true;
  try { const c = await getMarketingConsent({ email: String(user.email || ""), userId: user.id }); if (c !== null) syncedMarketing = c; } catch {}
  return NextResponse.json({
    success: true,
    profile: metrics,
    cohort,
    achievements,
    history: historyResult.data || [],
    goals: goalsResult.data || [],
    preferences: { ...(preferencesResult.data || { email_enabled: true, weekly_digest_enabled: true, important_email_enabled: true, marketing_enabled: false }), marketing_enabled: syncedMarketing },
    points: unlocked.reduce((sum: number, item: any) => sum + Number((catalogResult.data || []).find((a: any) => a.code === item.achievement_code)?.points || 0), 0),
  });
}

export async function POST(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) return jsonError("unauthorized", 401);

  const body = await request.json().catch(() => ({}));
  // [08/12/2026] Caixa "Quero receber dicas e novidades" do primeiro login:
  // mexe só em marketing_enabled e preserva as outras preferências.
  if (body.action === "set_marketing") {
    const result = await setMarketingConsent({ email: String(user.email || ""), userId: user.id, enabled: body.marketing_enabled === true, source: "site_first_login" });
    if (!result.ok) return jsonError("preferences_save_failed", 500);
    return NextResponse.json({ success: true });
  }
  if (body.action === "marketing_status") {
    let status: boolean | null = null;
    try { status = await getMarketingConsent({ email: String(user.email || ""), userId: user.id }); } catch {}
    return NextResponse.json({ success: true, marketing_enabled: status });
  }

  if (body.action === "save_preferences") {
    const preferences = {
      user_id: user.id,
      email_enabled: body.email_enabled !== false,
      weekly_digest_enabled: body.weekly_digest_enabled !== false,
      important_email_enabled: body.important_email_enabled !== false,
      marketing_enabled: body.marketing_enabled === true,
      updated_at: new Date().toISOString(),
    };
    const { error } = await supabaseAdmin.from("achievement_preferences").upsert(preferences, { onConflict: "user_id" });
    if (error) return jsonError(`preferences_save_failed: ${error.message}`, 500);
    // Mantém a extensão em sincronia com a chave de Conquistas > Notificações.
    try { await supabaseAdmin.from("tubex_marketing_consent").upsert({ email: String(user.email || "").trim().toLowerCase(), marketing_enabled: preferences.marketing_enabled, source: "site_settings", updated_at: preferences.updated_at }, { onConflict: "email" }); } catch {}
    return NextResponse.json({ success: true });
  }

  if (body.action === "create_goal") {
    const metric = String(body.metric || "");
    const title = String(body.title || "").trim().slice(0, 100);
    const target = Number(body.target_value);
    if (!["subscriber_count", "total_views", "video_count"].includes(metric) || !title || !Number.isSafeInteger(target) || target < 1) {
      return jsonError("invalid_goal");
    }
    const { data: profile } = await supabaseAdmin.from("creator_channel_profiles").select("channel_id,subscriber_count,total_views,video_count").eq("user_id", user.id).maybeSingle();
    if (!profile?.channel_id) return jsonError("connect_youtube_channel_first", 409);
    const { error } = await supabaseAdmin.from("achievement_goals").insert({
      user_id: user.id, channel_id: profile.channel_id, metric, title, target_value: target,
      baseline_value: Number(profile[metric as keyof typeof profile] || 0),
      current_value: Number(profile[metric as keyof typeof profile] || 0),
    });
    if (error) return jsonError(`goal_create_failed: ${error.message}`, 500);
    return NextResponse.json({ success: true });
  }

  if (body.action !== "sync_channel") return jsonError("unsupported_action");
  const accessToken = String(body.accessToken || "").trim();
  const requestedChannelId = String(body.channelId || "").trim();
  if (!accessToken) return jsonError("youtube_authorization_required", 401);

  const channelQuery = requestedChannelId ? `id=${encodeURIComponent(requestedChannelId)}` : "mine=true";
  const channelResponse = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&" + channelQuery, {
    headers: { Authorization: `Bearer ${accessToken}` }, cache: "no-store",
  });
  const channelPayload = await channelResponse.json().catch(() => ({}));
  if (!channelResponse.ok) return jsonError(channelPayload?.error?.message || "youtube_channel_fetch_failed", channelResponse.status);
  const channel = (channelPayload.items || [])[0];
  if (!channel?.id) return jsonError("channel_not_found_or_not_authorized", 404);

  const stats = channel.statistics || {};
  const metrics = {
    subscriber_count: Math.max(0, Number(stats.subscriberCount || 0)),
    total_views: Math.max(0, Number(stats.viewCount || 0)),
    video_count: Math.max(0, Number(stats.videoCount || 0)),
  };
  const snapshotDate = saoPauloDate();
  const profile = {
    user_id: user.id,
    channel_id: channel.id,
    channel_title: String(channel.snippet?.title || "Canal").slice(0, 200),
    channel_thumbnail: channel.snippet?.thumbnails?.high?.url || channel.snippet?.thumbnails?.medium?.url || null,
    ...metrics,
    last_synced_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const { error: profileError } = await supabaseAdmin.from("creator_channel_profiles").upsert(profile, { onConflict: "user_id" });
  if (profileError) return jsonError(`profile_save_failed: ${profileError.message}`, 500);

  // Inscritos ocultos: o YouTube não informa o número, então essa métrica fica fora dos marcos.
  const known: ChannelMetrics = { ...metrics };
  if (stats.subscriberCount === undefined) delete known.subscriber_count;
  // As conquistas vêm antes do histórico do dia: a comparação usa o último valor guardado.
  let unlocked;
  try {
    unlocked = await unlockAchievements({ userId: user.id, email: user.email || "", channelId: channel.id, metrics: known, source: "youtube_data_api" });
  } catch (error: any) { return jsonError(error?.message || "unlock_failed", 500); }

  const { error: historyError } = await supabaseAdmin.from("channel_metric_history").upsert({
    user_id: user.id, channel_id: channel.id, snapshot_date: snapshotDate, ...metrics, source: HISTORY_SOURCES.site,
  }, { onConflict: "user_id,channel_id,snapshot_date" });
  if (historyError) return jsonError(`history_save_failed: ${historyError.message}`, 500);

  await updateGoals(user.id, channel.id, known);
  // Falha no e-mail não derruba a sincronização: a checagem automática tenta de novo.
  if (unlocked.celebrated.length) await sendPendingCelebrations({ userId: user.id, channelId: channel.id, urgentOnly: true }).catch((error) => console.warn("[TubeX achievements] email", error.message));

  return NextResponse.json({
    success: true, channel: { id: channel.id, title: profile.channel_title, thumbnail: profile.channel_thumbnail },
    metrics, recognized: unlocked.recognized.length, newlyUnlocked: unlocked.celebrated.map((item: any) => ({ code: item.code, title: item.title, tier: item.tier })),
    syncedAt: profile.last_synced_at,
  });
}
