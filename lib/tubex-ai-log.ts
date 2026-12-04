import { supabaseAdmin } from "@/lib/supabase-admin";

export type AIChatLog = {
  kind?: "chat" | "thumbnail";
  ok: boolean;
  code?: string | null;
  mode?: string | null;
  action?: string | null;
  model?: string | null;
  credits?: number;
  durationMs?: number;
  promptTokens?: number | null;
  completionTokens?: number | null;
  costUsd?: number | null;
};

/**
 * Grava o resultado de cada pedido à IA (tabela tubex_ai_chat_log).
 * Nunca derruba a resposta: sem a migração, só registra um aviso no log.
 */
export async function logAIChat(user: { id: string; email?: string | null }, entry: AIChatLog) {
  try {
    const row: Record<string, unknown> = {
      user_id: user.id,
      email: user.email ? String(user.email).toLowerCase() : null,
      kind: entry.kind || "chat",
      ok: entry.ok,
      code: entry.code || null,
      mode: entry.mode || null,
      action: entry.action || null,
      model: entry.model || null,
      credits: Math.max(0, Math.round(entry.credits || 0)),
      duration_ms: entry.durationMs != null ? Math.round(entry.durationMs) : null,
      created_at: new Date().toISOString(),
    };
    const usage = entry.promptTokens != null || entry.completionTokens != null || entry.costUsd != null
      ? { prompt_tokens: entry.promptTokens ?? null, completion_tokens: entry.completionTokens ?? null, cost_usd: entry.costUsd != null ? Number(entry.costUsd.toFixed(6)) : null }
      : null;
    let { error } = await supabaseAdmin.from("tubex_ai_chat_log").insert(usage ? { ...row, ...usage } : row);
    // Colunas de custo vêm da migração v20; sem ela, grava o registro sem o custo.
    if (error && usage && /column|schema cache/i.test(error.message)) ({ error } = await supabaseAdmin.from("tubex_ai_chat_log").insert(row));
    if (error) console.warn("[TubeX AI log]", error.message);
  } catch (error: any) {
    console.warn("[TubeX AI log]", error?.message || error);
  }
}
