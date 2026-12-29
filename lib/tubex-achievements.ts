import { createHash } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { achievementEmailAttachments, buildAchievementEmail } from "@/lib/achievement-email";
import { getResendFromEmail } from "@/lib/resend-config";
import { resendPost } from "@/lib/resend-send";
import { RESERVE_SYSTEM, RESERVE_URGENT, resendBudget } from "@/lib/resend-budget";
import { CHANNEL_METRICS, MILESTONES, type ChannelMetric } from "@/lib/tubex-milestones";

/**
 * Regra única das conquistas, usada pela checagem automática (/api/achievements/check), pelo botão
 * "Atualizar meu canal" e pela extensão.
 *
 * - Marco cruzado há pouco: desbloqueia e manda o parabéns por e-mail (um só por canal, mesmo que
 *   vários marcos tenham sido cruzados juntos).
 * - Marco que o canal já tinha há tempo: entra na coleção em silêncio (evidence.retroactive).
 *
 * O e-mail pendente fica marcado em user_achievements (evidence.celebrate = "pending" e
 * email_notified_at vazio). Se o Resend falhar, a próxima checagem tenta de novo por 14 dias.
 *
 * Fila por prioridade (o Resend grátis tem 100 e-mails por dia para tudo): marco grande sai no mesmo dia;
 * os outros usam o que sobra da cota e podem sair nos dias seguintes. Quem espera sobe na fila.
 */
export type ChannelMetrics = Partial<Record<ChannelMetric, number>>;

/** Origem gravada no histórico por este código. As antigas indicam canal ainda não conferido com o catálogo novo. */
export const HISTORY_SOURCES = { site: "site_sync_v2", extension: "extension_sync_v2", auto: "auto_check_v2" } as const;
export const isCurrentSource = (source: unknown) => Object.values(HISTORY_SOURCES).includes(source as any);

const DAY = 86_400_000;
const RECENT_DAYS = 7;
const HISTORY_DAYS = 30;
const RETRY_DAYS = 14;

export function saoPauloDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(new Date(Date.now() - offsetDays * DAY));
  const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${v.year}-${v.month}-${v.day}`;
}

let catalogReady: Promise<void> | null = null;
/** Grava no catálogo os marcos que ainda não existem. Não altera os que já estão lá. */
export function ensureMilestoneCatalog() {
  catalogReady ||= (async () => {
    const { error } = await supabaseAdmin.from("achievement_catalog").upsert(MILESTONES, { onConflict: "code", ignoreDuplicates: true });
    if (error) throw new Error(`catalog_seed_failed: ${error.message}`);
  })().catch((error) => { catalogReady = null; throw error; });
  return catalogReady;
}

/** Valor do canal antes da janela recente. null = não sabemos, então nada é tratado como novidade. */
async function baselineMetrics(userId: string, channelId: string): Promise<Record<ChannelMetric, number> | null> {
  const { data, error } = await supabaseAdmin.from("channel_metric_history")
    .select("snapshot_date,subscriber_count,total_views,video_count")
    .eq("user_id", userId).eq("channel_id", channelId).gte("snapshot_date", saoPauloDate(HISTORY_DAYS))
    .order("snapshot_date", { ascending: true });
  if (error) throw new Error(`history_read_failed: ${error.message}`);
  const rows = data || [];
  const cutoff = saoPauloDate(RECENT_DAYS);
  const row: any = rows.filter((r: any) => String(r.snapshot_date) <= cutoff).pop() || rows[0];
  return row ? { subscriber_count: Number(row.subscriber_count), total_views: Number(row.total_views), video_count: Number(row.video_count) } : null;
}

export type UnlockResult = { celebrated: any[]; recognized: any[] };

/**
 * Desbloqueia os marcos já alcançados. Chame ANTES de gravar o histórico do dia, porque a comparação
 * usa o último valor guardado. `extras` são métricas fora do canal (nota da auditoria, top da semana).
 */
export async function unlockAchievements(input: {
  userId: string; email: string; channelId: string; metrics: ChannelMetrics; source: string;
  extras?: Record<string, { value: number; achievedValue?: number; evidence?: Record<string, unknown> }>;
}): Promise<UnlockResult> {
  await ensureMilestoneCatalog();
  const { userId, channelId, metrics, extras = {} } = input;
  const [{ data: catalog, error: catalogError }, baseline] = await Promise.all([
    supabaseAdmin.from("achievement_catalog").select("*").eq("active", true),
    baselineMetrics(userId, channelId),
  ]);
  if (catalogError) throw new Error(`catalog_read_failed: ${catalogError.message}`);

  const snapshotDate = saoPauloDate();
  const rows: any[] = [];
  for (const item of catalog || []) {
    const isChannelMetric = CHANNEL_METRICS.includes(item.metric);
    const value = isChannelMetric ? metrics[item.metric as ChannelMetric] : extras[item.metric]?.value;
    const threshold = Number(item.threshold);
    if (value === undefined || value < threshold) continue;
    const evidence: Record<string, unknown> = { source: input.source, snapshot_date: snapshotDate, threshold, ...(extras[item.metric]?.evidence || {}) };
    if (isChannelMetric) {
      const before = baseline?.[item.metric as ChannelMetric];
      // Zero guardado num canal que já é grande é contagem oculta ou leitura falha, não um ponto de partida.
      const known = before !== undefined && !(before === 0 && value > 100);
      if (known && threshold > before) evidence.celebrate = "pending";
      else evidence.retroactive = true;
    }
    rows.push({ user_id: userId, channel_id: channelId, achievement_code: item.code, achieved_value: extras[item.metric]?.achievedValue ?? value, evidence });
  }
  if (!rows.length) return { celebrated: [], recognized: [] };

  // Só voltam as linhas realmente inseridas: conquista repetida não gera novo aviso.
  const { data: inserted, error } = await supabaseAdmin.from("user_achievements")
    .upsert(rows, { onConflict: "user_id,channel_id,achievement_code", ignoreDuplicates: true }).select("achievement_code,evidence");
  if (error) throw new Error(`unlock_failed: ${error.message}`);
  const byCode = new Map((catalog || []).map((item: any) => [item.code, item]));
  const celebrated: any[] = [];
  const recognized: any[] = [];
  for (const row of inserted || []) (row.evidence?.retroactive ? recognized : celebrated).push(byCode.get(row.achievement_code));

  if (celebrated.length && input.email) {
    const { error: digestError } = await supabaseAdmin.from("achievement_email_logs").insert(celebrated.map((item) => ({
      user_id: userId, email: input.email, kind: "achievement_digest_item", achievement_code: item.code, status: "pending",
    })));
    if (digestError) console.warn("[TubeX achievements] digest", digestError.message);
  }
  return { celebrated, recognized };
}

/** Metas pessoais seguem os mesmos números do canal. */
export async function updateGoals(userId: string, channelId: string, metrics: ChannelMetrics, activeGoals?: any[]) {
  const goals = activeGoals || (await supabaseAdmin.from("achievement_goals").select("*").eq("user_id", userId).eq("channel_id", channelId).eq("status", "active")).data || [];
  for (const goal of goals) {
    const current = metrics[goal.metric as ChannelMetric];
    if (current === undefined || current === Number(goal.current_value)) continue;
    const completed = current >= Number(goal.target_value);
    await supabaseAdmin.from("achievement_goals").update({
      current_value: current, status: completed ? "completed" : "active", completed_at: completed ? new Date().toISOString() : null,
    }).eq("id", goal.id);
  }
}

/* ---------------- E-mail ---------------- */

const isDeliverable = (email: unknown) => {
  const value = String(email || "").trim().toLowerCase();
  return value.includes("@") && !value.endsWith("@pages.plusgoogle.com");
};

/** Conta de canal de marca tem e-mail técnico do Google: nesse caso usa o e-mail que conectou o canal. */
async function recipientEmail(userId: string, channelId: string) {
  const { data, error } = await supabaseAdmin.auth.admin.getUserById(userId);
  if (error) throw new Error(error.message);
  if (isDeliverable(data.user?.email)) return String(data.user!.email).trim().toLowerCase();
  const { data: channel } = await supabaseAdmin.from("tubex_google_channels").select("google_email").eq("user_id", userId).eq("channel_id", channelId).maybeSingle();
  return isDeliverable(channel?.google_email) ? String(channel!.google_email).trim().toLowerCase() : "";
}

async function channelIdentity(userId: string, channelId: string) {
  const { data: profile } = await supabaseAdmin.from("creator_channel_profiles").select("channel_title,channel_thumbnail").eq("user_id", userId).eq("channel_id", channelId).maybeSingle();
  if (profile) return { title: profile.channel_title || "Seu canal", thumbnail: profile.channel_thumbnail };
  const { data: channel } = await supabaseAdmin.from("tubex_google_channels").select("title,thumbnail").eq("user_id", userId).eq("channel_id", channelId).maybeSingle();
  return { title: channel?.title || "Seu canal", thumbnail: channel?.thumbnail || null };
}

type Mail = { from: string; to: string[]; subject: string; html: string; attachments?: unknown[] };
class MailError extends Error { constructor(message: string, readonly rateLimited: boolean, readonly quotaExceeded: boolean) { super(message); } }
async function sendEmail(mail: Mail, idempotencyKey: string) {
  const result = await resendPost("/emails", mail, { idempotencyKey });
  if (result.ok) return String(result.data?.id || "");
  // Mesmo parabéns já aceito pelo Resend (ex.: canal ligado a duas contas da mesma pessoa).
  if (result.status === 409) return "";
  throw new MailError(result.error, result.rateLimited, result.quotaExceeded);
}

/** 1 = sai hoje (1 mil inscritos ou mais, 1 milhão de views ou mais); 2 = pode ficar para amanhã; 3 = o que sobrar. */
export function celebrationPriority(metric: string, threshold: number): 1 | 2 | 3 {
  if (metric === "subscriber_count") return threshold >= 1_000 ? 1 : threshold >= 100 ? 2 : 3;
  if (metric === "total_views") return threshold >= 1_000_000 ? 1 : threshold >= 10_000 ? 2 : 3;
  return threshold >= 100 ? 2 : 3;
}

/**
 * Envia os parabéns pendentes (de um canal ou de todos). Um e-mail por canal, do mais importante para o
 * menos. Com `urgentOnly`, só os marcos grandes: os outros esperam a checagem diária.
 * `keepFree` é o espaço da cota de hoje já prometido às campanhas.
 */
export async function sendPendingCelebrations(options: { userId?: string; channelId?: string; deadline?: number; urgentOnly?: boolean; keepFree?: number } = {}) {
  const from = getResendFromEmail();
  const summary = { sent: 0, failed: 0, skipped: 0, postponed: 0 };
  if (!process.env.RESEND_API_KEY || !from) return summary;

  let query = supabaseAdmin.from("user_achievements").select("id,user_id,channel_id,achievement_code,achieved_value,unlocked_at")
    .is("email_notified_at", null).eq("evidence->>celebrate", "pending").gte("unlocked_at", new Date(Date.now() - RETRY_DAYS * DAY).toISOString());
  if (options.userId) query = query.eq("user_id", options.userId);
  if (options.channelId) query = query.eq("channel_id", options.channelId);
  const { data: pending, error } = await query.order("unlocked_at", { ascending: true }).limit(1000);
  if (error) throw new Error(`pending_read_failed: ${error.message}`);
  if (!pending?.length) return summary;

  const { data: catalog, error: catalogError } = await supabaseAdmin.from("achievement_catalog").select("code,title,description,metric,threshold");
  if (catalogError) throw new Error(`catalog_read_failed: ${catalogError.message}`);
  const byCode = new Map((catalog || []).map((item: any) => [item.code, item]));
  const attachments = await achievementEmailAttachments();
  const groups = new Map<string, any[]>();
  for (const row of pending) {
    const key = `${row.user_id}:${row.channel_id}`;
    groups.set(key, [...(groups.get(key) || []), row]);
  }

  const queue = [...groups.values()].map((rows) => {
    const priority = Math.min(...rows.map((row) => { const item: any = byCode.get(row.achievement_code); return item ? celebrationPriority(item.metric, Number(item.threshold)) : 3; }));
    const oldest = Math.min(...rows.map((row) => new Date(row.unlocked_at).getTime()));
    // A cada 2 dias de espera, sobe um degrau (sem passar na frente dos marcos grandes).
    return { rows, priority, oldest, rank: priority === 1 ? 0 : Math.max(1, priority - Math.floor((Date.now() - oldest) / (2 * DAY))) };
  }).filter((entry) => !options.urgentOnly || entry.priority === 1).sort((a, b) => a.rank - b.rank || a.oldest - b.oldest);
  if (!queue.length) return summary;
  // Sem saber a cota, segue enviando: o próprio Resend recusa o excesso e a fila continua guardada.
  let left = (await resendBudget())?.remaining ?? Infinity;

  let limited = 0;
  for (const [index, { rows, priority }] of queue.entries()) {
    if (options.deadline && Date.now() > options.deadline) { summary.postponed = queue.length - index; break; }
    // A fila está em ordem: se este não cabe na cota de hoje, os próximos também não.
    if (left <= (priority === 1 ? RESERVE_SYSTEM : RESERVE_URGENT + (options.keepFree || 0))) { summary.postponed = queue.length - index; break; }
    const { user_id: userId, channel_id: channelId } = rows[0];
    // Reserva antes de enviar: duas checagens ao mesmo tempo não mandam o mesmo e-mail.
    const { data: claimed, error: claimError } = await supabaseAdmin.from("user_achievements")
      .update({ email_notified_at: new Date().toISOString() }).in("id", rows.map((row) => row.id)).is("email_notified_at", null).select("id,achievement_code,achieved_value");
    if (claimError) { console.warn("[TubeX achievements] claim", claimError.message); summary.failed++; continue; }
    if (!claimed?.length) continue;

    let email = "";
    try {
      const { data: preferences, error: preferencesError } = await supabaseAdmin.from("achievement_preferences").select("email_enabled,important_email_enabled").eq("user_id", userId).maybeSingle();
      if (preferencesError) throw new Error(preferencesError.message);
      if (preferences?.email_enabled === false || preferences?.important_email_enabled === false) { summary.skipped++; continue; }
      email = await recipientEmail(userId, channelId);
      if (!email) { summary.skipped++; continue; }

      // O maior marco de cada tipo; inscritos na frente.
      const best = CHANNEL_METRICS.flatMap((metric) => claimed
        .map((row: any) => ({ ...byCode.get(row.achievement_code), value: Number(row.achieved_value) }))
        .filter((item: any) => item.metric === metric)
        .sort((a: any, b: any) => Number(b.threshold) - Number(a.threshold)).slice(0, 1));
      const [main, ...others] = best;
      if (!main) { summary.skipped++; continue; }
      const channel = await channelIdentity(userId, channelId);
      const key = createHash("sha256").update([email, channelId, ...best.map((item: any) => item.code)].join("|")).digest("hex");
      const providerId = await sendEmail({
        from, to: [email], subject: `Parabéns! ${main.title} no canal ${channel.title} 🏆`,
        html: buildAchievementEmail({
          title: main.title, description: main.description, channel: channel.title, value: main.value, channelLogo: channel.thumbnail,
          alsoUnlocked: others.map((item: any) => item.title), inlineBrandLogo: attachments.length > 0,
        }),
        ...(attachments.length ? { attachments } : {}),
      }, `tubex-achievement-${key}`);
      summary.sent++;
      left--;
      await supabaseAdmin.from("achievement_email_logs").insert({ user_id: userId, email, kind: "important_achievement", achievement_code: main.code, status: "sent", provider_id: providerId || null });
    } catch (mailError: any) {
      summary.failed++;
      await supabaseAdmin.from("user_achievements").update({ email_notified_at: null }).in("id", claimed.map((row: any) => row.id));
      await supabaseAdmin.from("achievement_email_logs").insert({ user_id: userId, email, kind: "important_achievement", status: "failed", error: String(mailError?.message || mailError).slice(0, 500) });
      // Limite do Resend persistindo: para por aqui. O que falta continua pendente para a próxima checagem.
      if (mailError?.quotaExceeded || (mailError?.rateLimited && ++limited >= 2)) break;
    }
  }
  return summary;
}
