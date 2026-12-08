import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { supabaseAdmin } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Página aberta pelo Chrome quando a pessoa remove a extensão.
 * Na extensão (background/service worker), uma linha só:
 *   chrome.runtime.setUninstallURL(`https://tubexai.com.br/api/extension/uninstall?i=${installId}`);
 *
 * Grava o evento extension_uninstalled ligado à instalação (e à conta do site, se houver)
 * e manda a pessoa para a página inicial. Sem login: o install_id é aleatório.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const installId = String(url.searchParams.get("i") || url.searchParams.get("install_id") || "").replace(/[^\w.:-]/g, "").slice(0, 64);
  // [TubeX feedback 2026-12-08] Depois de registrar, abre a pesquisa curta de
  // motivo (/tchau). A página é estática e não depende do banco para abrir.
  const version = String(url.searchParams.get("v") || "").replace(/[^\w.-]/g, "").slice(0, 20);
  const survey = new URL("/tchau", url.origin);
  if (installId && !installId.startsWith("web-")) survey.searchParams.set("i", installId);
  if (version) survey.searchParams.set("v", version);
  if (!installId || installId.startsWith("web-")) return NextResponse.redirect(survey);
  try {
    const { data: install } = await supabaseAdmin.from("tubex_installations").select("install_id,user_id").eq("install_id", installId).maybeSingle();
    // Só registra instalações conhecidas (evita lixo de links inventados).
    if (install) {
      const { data: recent } = await supabaseAdmin.from("tubex_events").select("id").eq("install_id", installId)
        .eq("event_name", "extension_uninstalled").gte("created_at", new Date(Date.now() - 3_600_000).toISOString()).limit(1);
      if (!recent?.length) {
        const now = new Date().toISOString();
        const { error } = await supabaseAdmin.from("tubex_events").insert({
          id: randomUUID(),
          user_id: install.user_id || null,
          install_id: installId,
          session_id: null,
          event_name: "extension_uninstalled",
          module: "installation",
          properties: { source: "extension_uninstall_url" },
          created_at: now,
        });
        if (error) console.warn("[TubeX uninstall]", error.message);
      }
    }
  } catch (error: any) {
    console.warn("[TubeX uninstall]", error?.message || error);
  }
  return NextResponse.redirect(survey);
}
