import type { Session } from "@supabase/supabase-js";

async function getSessionId(session: Session) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session.access_token));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export async function recordWebProductEvent(session: Session | null, eventName: string, module: string, properties: Record<string, unknown> = {}) {
  if (!session?.access_token || !session.user.id || typeof window === "undefined") return false;
  try {
    const sessionId = await getSessionId(session);
    const response = await fetch("/api/analytics/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({
        install_id: session.user.id, // uuid: "web-<id>" era recusado pelo banco
        session_id: sessionId,
        event_name: eventName,
        module,
        queued_at: Date.now(),
        properties: { source: "web_dashboard", ...properties },
      }),
      keepalive: true,
    });
    return response.ok;
  } catch {
    // Analytics should not block a successful sign-in.
    return false;
  }
}

export function recordWebLogin(session: Session | null) {
  return recordWebProductEvent(session, "login_success", "web_dashboard");
}

export async function recordInitialDashboardOpen(session: Session | null) {
  if (!session?.user.id || typeof window === "undefined") return;
  const key = `tubex-dashboard-open-recorded:${session.user.id}`;
  if (sessionStorage.getItem(key)) return;
  sessionStorage.setItem(key, "pending");
  const saved = await recordWebProductEvent(session, "module_opened", "dashboard");
  if (saved) sessionStorage.setItem(key, "1");
  else sessionStorage.removeItem(key);
}
