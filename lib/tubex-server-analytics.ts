import { after } from "next/server";
import { createHash, randomUUID } from "node:crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";

export async function recordServerProductEvent(request: Request, userId: string, eventName: string, module: string, extra: Record<string, string | number | null> = {}) {
  if (!userId) return;
  const bearer = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const sessionId = bearer ? createHash("sha256").update(bearer).digest("hex").slice(0, 32) : null;
  try {
    // tubex_events.install_id é uuid em produção: "web-<id>" era recusado e o evento do site se perdia.
    const { error } = await supabaseAdmin.from("tubex_events").insert({
      id: randomUUID(),
      created_at: new Date().toISOString(),
      user_id: userId,
      install_id: userId,
      session_id: sessionId,
      event_name: eventName,
      module,
      properties: { ...extra, source: "web_dashboard" },
    });
    if (error) console.warn("[TubeX product analytics] event not recorded", eventName, error.message);
  } catch (error: any) {
    console.warn("[TubeX product analytics] event not recorded", eventName, error?.message || error);
  }
}

/**
 * [uso do site 2026-12-08] Registra que uma ferramenta do SITE foi usada (pesquisa, tags,
 * ideias, Trends, Outliers). Roda depois da resposta (after), então não atrasa a pessoa,
 * e nunca derruba a rota: qualquer erro só vira aviso no log. Um insert por ação real
 * (nada de evento por clique/tecla), dentro da regra de CPU da Vercel.
 */
export function recordSiteToolUse(request: Request, userId: string | null | undefined, module: string, extra: Record<string, string | number | null> = {}) {
  if (!userId) return;
  const run = () => recordServerProductEvent(request, String(userId), "tool_used", module, extra);
  try { after(run); }
  catch { void run(); /* fora do contexto de requisição: grava direto */ }
}
