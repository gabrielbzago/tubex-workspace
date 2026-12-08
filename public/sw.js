/* TubeX service worker (PWA, 2026-12-08)
 * Leve de propósito:
 *  - NÃO toca em /api/* (chat de IA em streaming, checkout, login), nem em outros domínios
 *    (Supabase, Google, Stripe) e nem em nada que não seja GET.
 *  - Arquivos estáticos do Next (/_next/static, têm hash no nome) e ícones: cache primeiro.
 *  - Páginas: sempre rede primeiro; só sem internet mostra a última versão salva ou /offline.html.
 *  - Nenhum polling, nenhuma sincronização em segundo plano (zero custo de CPU na Vercel).
 */
const VERSION = "tubex-pwa-v1";
const STATIC_CACHE = `${VERSION}-static`;
const PAGE_CACHE = `${VERSION}-pages`;
const PRECACHE = ["/offline.html", "/pwa/icon-192.png", "/pwa/icon-512.png", "/logo.png", "/icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(STATIC_CACHE).then((cache) => cache.addAll(PRECACHE)).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => !key.startsWith(VERSION)).map((key) => caches.delete(key)));
    if (self.registration.navigationPreload) { try { await self.registration.navigationPreload.enable(); } catch (_) {} }
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data === "tubex-sw-skip-waiting") self.skipWaiting();
});

function isStaticAsset(url) {
  return url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/pwa/") || /\.(?:png|jpg|jpeg|svg|webp|ico|woff2?)$/i.test(url.pathname);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/_next/data/") || url.pathname === "/sw.js") return;
  if (request.headers.get("range")) return;

  if (request.mode === "navigate") {
    event.respondWith((async () => {
      try {
        const preload = await event.preloadResponse;
        const response = preload || await fetch(request);
        // Guarda só a casca das páginas principais (sem query: ?code= do login nunca fica salvo).
        if (response.ok && (url.pathname === "/" || url.pathname === "/dashboard")) {
          const copy = response.clone();
          caches.open(PAGE_CACHE).then((cache) => cache.put(url.pathname, copy)).catch(() => {});
        }
        return response;
      } catch (_) {
        const cached = await caches.match(url.pathname, { cacheName: PAGE_CACHE });
        return cached || (await caches.match("/offline.html")) || new Response("Sem conexão", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
    })());
    return;
  }

  if (isStaticAsset(url)) {
    event.respondWith((async () => {
      const cached = await caches.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok && response.type === "basic") {
        const copy = response.clone();
        caches.open(STATIC_CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
      }
      return response;
    })());
  }
});
