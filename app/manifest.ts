import type { MetadataRoute } from "next";

/**
 * [PWA 2026-12-08] Manifest do app TubeX (instalável no Android, iPhone e desktop).
 * Servido em /manifest.webmanifest e ligado automaticamente pelo Next no <head>.
 * Os atalhos abrem direto uma aba do painel (/dashboard?tab=...).
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/dashboard",
    name: "TubeX — Crescimento no YouTube",
    short_name: "TubeX",
    description: "Análises do seu canal, TubeX AI, pesquisa de palavras-chave e ideias de vídeo no bolso.",
    start_url: "/dashboard?source=pwa",
    scope: "/",
    display: "standalone",
    display_override: ["window-controls-overlay", "standalone"],
    orientation: "portrait",
    background_color: "#070b14",
    theme_color: "#070b14",
    lang: "pt-BR",
    dir: "ltr",
    categories: ["productivity", "business", "utilities"],
    prefer_related_applications: false,
    icons: [
      { src: "/pwa/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/pwa/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/pwa/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      { name: "TubeX AI", short_name: "TubeX AI", description: "Converse com seu copiloto de YouTube", url: "/dashboard?tab=ai&source=pwa", icons: [{ src: "/pwa/shortcut-96.png", sizes: "96x96", type: "image/png" }] },
      { name: "Analytics do canal", short_name: "Analytics", description: "CTR, retenção e público", url: "/dashboard?tab=analytics&source=pwa", icons: [{ src: "/pwa/shortcut-96.png", sizes: "96x96", type: "image/png" }] },
      { name: "Pesquisar palavras-chave", short_name: "Pesquisar", description: "Palavras-chave e ideias de vídeo", url: "/dashboard?tab=research&source=pwa", icons: [{ src: "/pwa/shortcut-96.png", sizes: "96x96", type: "image/png" }] },
    ],
  };
}
