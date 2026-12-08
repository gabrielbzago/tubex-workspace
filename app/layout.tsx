import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import PwaInstall from "@/components/pwa-install";

// Fontes via Google Fonts (link) em vez de next/font: o next/font/google quebrava o build na Vercel (Turbopack).
const FONTS_URL = "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap";

export const metadata: Metadata = {
  title: "TubeX — YouTube Growth Workspace",
  description:
    "TubeX: extensão de crescimento no YouTube com SEO, IA, tendências e ferramentas para creators.",
  applicationName: "TubeX",
  icons: {
    icon: [{ url: "/icon.png" }, { url: "/pwa/icon-192.png", sizes: "192x192", type: "image/png" }],
    apple: [{ url: "/pwa/apple-touch-icon.png", sizes: "180x180" }],
  },
  // [PWA 2026-12-08] iPhone: abre em tela cheia quando adicionado à Tela de Início.
  appleWebApp: { capable: true, title: "TubeX", statusBarStyle: "black-translucent" },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#070b14" },
    { media: "(prefers-color-scheme: light)", color: "#f6f7f9" },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="pt-BR" data-theme="system" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link rel="stylesheet" href={FONTS_URL} />
        <script dangerouslySetInnerHTML={{ __html: `(() => { try { const saved = localStorage.getItem("tubex-theme"); const mode = saved === "light" || saved === "dark" ? saved : "system"; const root = document.documentElement; root.dataset.theme = mode; root.classList.toggle("light", mode === "light"); root.classList.toggle("dark", mode === "dark"); root.style.colorScheme = mode === "system" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : mode; root.dataset.themeResolved = root.style.colorScheme; } catch (_) {} })();` }} />
      </head>
      <body>{children}<PwaInstall /></body>
    </html>
  );
}
