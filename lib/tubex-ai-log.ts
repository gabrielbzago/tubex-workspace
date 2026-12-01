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
};

/**
 * Grava o resultado de cada pedido à IA (tabela tubex_ai_chat_log).
 * Nunca derruba a resposta: sem a migração, só registra um aviso no log.
 */
export async function logAIChat(user: { id: string; email?: string | null }, entry: AIChatLog) {
  try {
    const { error } = await supabaseAdmin.from("tubex_ai_chat_log").insert({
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
    });
    if (error) console.warn("[TubeX AI log]", error.message);
  } catch (error: any) {
    console.warn("[TubeX AI log]", error?.message || error);
  }
}
