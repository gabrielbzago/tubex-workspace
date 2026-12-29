import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { fetchAllPages } from "@/lib/tubex-paged";
import { refreshGoogleAccessToken } from "@/lib/tubex-google-token";
import { ownerEmails } from "@/lib/tubex-owner";
import { HISTORY_SOURCES, isCurrentSource, saoPauloDate, sendPendingCelebrations, unlockAchievements, updateGoals, type ChannelMetrics } from "@/lib/tubex-achievements";
import { campaignSlotsToday } from "@/lib/tubex-campaigns";
import { CHANNEL_METRICS, crossedMilestone } from "@/lib/tubex-milestones";

/**
 * Checagem automática dos marcos de TODOS os canais conectados, sem ninguém abrir o site.
 * Chamada pelo Vercel Cron (1x por dia) e, se o SQL supabase/tubex-achievements-cron.sql for rodado,
 * também pelo Supabase a cada 15 minutos. Pode rodar quantas vezes for: não repete e-mail.
 *
 * Os números são públicos e vêm de channels.list em lotes de 50 canais (1 unidade de cota por lote),
 * com YOUTUBE_API_KEY, se existir, ou com a conexão Google do dono do site.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const YT = "https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics";
const PROFILE_REFRESH_MS = 6 * 3_600_000;

type Target = { userId: string; channelId: string };
type Live = { metrics: ChannelMetrics; title: string; thumbnail: string | null };

async function readAll(table: string, columns: string, order: string[], filter?: (query: any) => any) {
  const { rows, error, truncated } = await fetchAllPages((from, to) => {
    let query: any = supabaseAdmin.from(table).select(columns);
    if (filter) query = filter(query);
    for (const column of order) query = query.order(column, { ascending: true });
    return query.range(from, to);
  });
  if (error) throw new Error(`${table}: ${error}`);
  if (truncated) throw new Error(`${table}: leitura incompleta`);
  return rows;
}

async function inParallel<T>(items: T[], size: number, deadline: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length && Date.now() < deadline) await work(items[next++]);
  }));
}

/** Credencial para ler números públicos: chave de API ou a conexão do dono do site. */
async function publicReader(): Promise<{ query: string; headers: Record<string, string> } | null> {
  const key = process.env.YOUTUBE_API_KEY;
  if (key) return { query: `&key=${encodeURIComponent(key)}`, headers: {} };
  const { data } = await supabaseAdmin.from("tubex_google_channels").select("user_id,channel_id").in("google_email", ownerEmails()).not("refresh_token", "is", null).limit(10);
  for (const row of data || []) {
    const token = await refreshGoogleAccessToken(String(row.user_id), String(row.channel_id));
    if (token.ok) return { query: "", headers: { Authorization: `Bearer ${token.accessToken}` } };
  }
  return null;
}

async function readChannels(query: string, headers: Record<string, string>) {
  const response = await fetch(YT + query, { headers, cache: "no-store" });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error?.message || `YouTube ${response.status}`);
  return (payload.items || []) as any[];
}

function toLive(channel: any): Live {
  const stats = channel.statistics || {};
  const metrics: ChannelMetrics = {};
  // Campo ausente (ex.: inscritos ocultos) fica de fora em vez de virar zero.
  if (stats.subscriberCount !== undefined) metrics.subscriber_count = Number(stats.subscriberCount);
  if (stats.viewCount !== undefined) metrics.total_views = Number(stats.viewCount);
  if (stats.videoCount !== undefined) metrics.video_count = Number(stats.videoCount);
  return {
    metrics, title: String(channel.snippet?.title || "Canal").slice(0, 200),
    thumbnail: channel.snippet?.thumbnails?.high?.url || channel.snippet?.thumbnails?.medium?.url || null,
  };
}

async function run(request: Request) {
  const secret = process.env.CRON_SECRET || "";
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ success: false, error: "unauthorized" }, { status: 401 });
  }
  const started = Date.now();
  const readDeadline = started + 25_000;
  const unlockDeadline = started + 38_000;
  const mailDeadline = started + 50_000;
  const errors: string[] = [];

  try {
    const [connected, profiles, recent, goals] = await Promise.all([
      readAll("tubex_google_channels", "user_id,channel_id,refresh_token", ["user_id", "channel_id"]),
      readAll("creator_channel_profiles", "user_id,channel_id,last_synced_at", ["user_id"]),
      readAll("channel_metric_history", "user_id,channel_id,snapshot_date,subscriber_count,total_views,video_count,source", ["snapshot_date", "id"], (q) => q.gte("snapshot_date", saoPauloDate(2))),
      readAll("achievement_goals", "id,user_id,channel_id,metric,target_value,current_value", ["id"], (q) => q.eq("status", "active")),
    ]);
    const keyOf = (row: any) => `${row.user_id}:${row.channel_id}`;
    const targets = new Map<string, Target>();
    for (const row of [...connected, ...profiles]) targets.set(keyOf(row), { userId: row.user_id, channelId: row.channel_id });
    const withToken = new Set(connected.filter((row) => row.refresh_token).map(keyOf));
    const profileByKey = new Map(profiles.map((row) => [keyOf(row), row]));
    const lastByKey = new Map(recent.map((row) => [keyOf(row), row])); // em ordem de data: fica o mais novo
    const goalsByKey = new Map<string, any[]>();
    for (const goal of goals) goalsByKey.set(keyOf(goal), [...(goalsByKey.get(keyOf(goal)) || []), goal]);

    // 1) Números atuais, 50 canais por chamada.
    const live = new Map<string, Live>();
    const ids = [...new Set([...targets.values()].map((target) => target.channelId))];
    const reader = await publicReader();
    if (reader) {
      const batches: string[][] = [];
      for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
      await inParallel(batches, 5, readDeadline, async (batch) => {
        try {
          for (const channel of await readChannels(`&maxResults=50&id=${batch.map(encodeURIComponent).join(",")}${reader.query}`, reader.headers)) live.set(channel.id, toLive(channel));
        } catch (error: any) { errors.push(`youtube: ${error?.message}`); }
      });
    }
    // Sem leitor público, ou com inscritos ocultos, usa a conexão do próprio canal.
    const own = [...targets.entries()].filter(([key, target]) => withToken.has(key) && (reader ? live.has(target.channelId) && live.get(target.channelId)!.metrics.subscriber_count === undefined : true));
    await inParallel(own, 5, readDeadline, async ([, target]) => {
      try {
        const token = await refreshGoogleAccessToken(target.userId, target.channelId);
        if (!token.ok) return;
        const channel = (await readChannels(`&id=${encodeURIComponent(target.channelId)}`, { Authorization: `Bearer ${token.accessToken}` }))[0];
        if (channel) live.set(channel.id, toLive(channel));
      } catch (error: any) { errors.push(`canal: ${error?.message}`); }
    });

    // 2) Só passa pela conferência completa quem cruzou um marco ou ainda não foi conferido.
    const today = saoPauloDate();
    const history: any[] = [];
    const saveHistory = (target: Target, metrics: ChannelMetrics, last: any) => {
      const value = (metric: (typeof CHANNEL_METRICS)[number]) => metrics[metric] ?? Number(last?.[metric] || 0);
      const row = { user_id: target.userId, channel_id: target.channelId, snapshot_date: today, subscriber_count: value("subscriber_count"), total_views: value("total_views"), video_count: value("video_count"), source: HISTORY_SOURCES.auto };
      const unchanged = last && String(last.snapshot_date) === today && isCurrentSource(last.source) && CHANNEL_METRICS.every((metric) => Number(last[metric]) === row[metric]);
      if (!unchanged) history.push(row);
    };
    const toProcess: [string, Target, Live][] = [];
    let checked = 0;
    for (const [key, target] of targets) {
      const current = live.get(target.channelId);
      if (!current) continue;
      checked++;
      const last = lastByKey.get(key);
      const settled = last && isCurrentSource(last.source) && !CHANNEL_METRICS.some((metric) => current.metrics[metric] !== undefined && crossedMilestone(metric, Number(last[metric]), current.metrics[metric]!));
      if (settled) saveHistory(target, current.metrics, last);
      else toProcess.push([key, target, current]);
    }

    let unlocked = 0;
    let processed = 0;
    await inParallel(toProcess, 8, unlockDeadline, async ([key, target, current]) => {
      try {
        const { data, error } = await supabaseAdmin.auth.admin.getUserById(target.userId);
        if (error) throw new Error(error.message);
        const result = await unlockAchievements({ ...target, email: data.user?.email || "", metrics: current.metrics, source: "tubex_auto_check" });
        unlocked += result.celebrated.length;
        processed++;
        // O histórico só anda depois do desbloqueio: se algo falhar, a próxima checagem repete.
        saveHistory(target, current.metrics, lastByKey.get(key));
      } catch (error: any) { errors.push(`conquistas: ${error?.message}`); }
    });

    for (let i = 0; i < history.length; i += 500) {
      const { error } = await supabaseAdmin.from("channel_metric_history").upsert(history.slice(i, i + 500), { onConflict: "user_id,channel_id,snapshot_date" });
      if (error) errors.push(`historico: ${error.message}`);
    }

    // 3) Parabéns por e-mail (inclui os que falharam em checagens anteriores).
    const emails = await sendPendingCelebrations({ deadline: mailDeadline, keepFree: await campaignSlotsToday().catch(() => 0) });

    // 4) Metas e o resumo do canal na tela inicial.
    const processedKeys = new Set(toProcess.map(([key]) => key));
    const stale = [...targets.entries()].filter(([key, target]) => {
      const profile: any = profileByKey.get(key);
      if (!live.has(target.channelId)) return false;
      const old = profile && (processedKeys.has(key) || Date.now() - new Date(profile.last_synced_at || 0).getTime() > PROFILE_REFRESH_MS);
      return old || goalsByKey.has(key);
    });
    await inParallel(stale, 8, mailDeadline, async ([key, target]) => {
      const current = live.get(target.channelId)!;
      if (goalsByKey.has(key)) await updateGoals(target.userId, target.channelId, current.metrics, goalsByKey.get(key));
      if (!profileByKey.has(key)) return;
      const now = new Date().toISOString();
      // O filtro por canal evita sobrescrever quem trocou de canal durante a checagem.
      const { error } = await supabaseAdmin.from("creator_channel_profiles")
        .update({ ...current.metrics, channel_title: current.title, channel_thumbnail: current.thumbnail, last_synced_at: now, updated_at: now })
        .eq("user_id", target.userId).eq("channel_id", target.channelId);
      if (error) errors.push(`perfil: ${error.message}`);
    });

    if (errors.length) console.warn("[TubeX achievements check]", errors.length, errors.slice(0, 5));
    return NextResponse.json({
      success: true, channels: targets.size, checked, reader: reader ? "public" : "own_tokens", processed, waiting: toProcess.length - processed,
      unlocked, emails, errors: errors.length, errorSamples: [...new Set(errors)].slice(0, 5), ms: Date.now() - started,
    });
  } catch (error: any) {
    console.error("[TubeX achievements check]", error);
    return NextResponse.json({ success: false, error: error?.message || "check_failed" }, { status: 500 });
  }
}

export const GET = run;
export const POST = run;
