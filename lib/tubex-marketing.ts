import { supabaseAdmin } from "@/lib/supabase-admin";

/**
 * Aceite de "dicas e novidades" sincronizado entre site e extensão (08/12/2026).
 * Fonte comum: public.tubex_marketing_consent (por e-mail). Para contas do site,
 * achievement_preferences.marketing_enabled também é gravado (Conquistas usa).
 * Regra de leitura: se existe linha no consent, ela vale; senão vale o
 * achievement_preferences. Toda gravação escreve nos dois lugares.
 */
const norm = (email: unknown) => String(email || "").trim().toLowerCase();

async function siteUserIdByEmail(email: string): Promise<string | null> {
  try {
    const { data } = await supabaseAdmin.from("users").select("id").eq("email", email).limit(1);
    return data?.[0]?.id ? String(data[0].id) : null;
  } catch { return null; }
}

export async function setMarketingConsent(opts: { email: string; userId?: string | null; enabled: boolean; source: string }) {
  const email = norm(opts.email);
  const now = new Date().toISOString();
  if (email) {
    const { error } = await supabaseAdmin.from("tubex_marketing_consent")
      .upsert({ email, marketing_enabled: opts.enabled, source: opts.source.slice(0, 30), updated_at: now }, { onConflict: "email" });
    if (error) console.warn("[TubeX marketing] consent:", error.message);
  }
  const userId = opts.userId || (email ? await siteUserIdByEmail(email) : null);
  if (!userId) return { ok: !!email };
  const { data: existing } = await supabaseAdmin.from("achievement_preferences").select("user_id").eq("user_id", userId).maybeSingle();
  const { error } = existing
    ? await supabaseAdmin.from("achievement_preferences").update({ marketing_enabled: opts.enabled, updated_at: now }).eq("user_id", userId)
    : await supabaseAdmin.from("achievement_preferences").insert({ user_id: userId, email_enabled: true, weekly_digest_enabled: true, important_email_enabled: true, marketing_enabled: opts.enabled, updated_at: now });
  if (error) console.warn("[TubeX marketing] prefs:", error.message);
  return { ok: !error };
}

/** true/false quando há resposta salva; null quando a pessoa nunca respondeu. */
export async function getMarketingConsent(opts: { email: string; userId?: string | null }): Promise<boolean | null> {
  const email = norm(opts.email);
  if (email) {
    const { data } = await supabaseAdmin.from("tubex_marketing_consent").select("marketing_enabled").eq("email", email).maybeSingle();
    if (data) return data.marketing_enabled === true;
  }
  const userId = opts.userId || (email ? await siteUserIdByEmail(email) : null);
  if (!userId) return null;
  const { data } = await supabaseAdmin.from("achievement_preferences").select("marketing_enabled").eq("user_id", userId).maybeSingle();
  return data ? data.marketing_enabled === true : null;
}

/** E-mails da tabela comum (para a campanha de novidades). */
export async function consentMap(): Promise<Map<string, boolean>> {
  const map = new Map<string, boolean>();
  for (let from = 0; from < 100_000; from += 1000) {
    const { data, error } = await supabaseAdmin.from("tubex_marketing_consent").select("email,marketing_enabled").range(from, from + 999);
    if (error) throw new Error(error.message);
    (data || []).forEach((r: any) => map.set(norm(r.email), r.marketing_enabled === true));
    if (!data || data.length < 1000) break;
  }
  return map;
}
