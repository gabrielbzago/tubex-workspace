import { supabaseAdmin } from "@/lib/supabase-admin";
import { isTubeXOwner } from "@/lib/tubex-owner";

/**
 * Cache curto em memória para os relatórios pesados do admin.
 *
 * Cada relatório lê dezenas de milhares de eventos do Supabase e monta tudo no servidor. Isso é
 * CPU pura (parse de JSON + agregação) e era refeito a cada abertura de aba, troca de sub-aba
 * e a cada 60s pelo auto-refresh. Na Vercel (Fluid), a mesma instância atende várias requisições,
 * então guardar a resposta por alguns minutos evita recalcular o mesmo relatório.
 *
 * - Só respostas 200 entram no cache.
 * - Pedidos simultâneos do mesmo relatório esperam o mesmo cálculo (sem duplicar).
 * - `?fresh=1` (botão Atualizar) ignora o cache.
 * - O acesso continua verificado em TODA chamada: sem owner, quem responde é a própria rota (401/403).
 */

type Entry = { at: number; body: string; status: number; contentType: string };
const store = new Map<string, Entry>();
const pending = new Map<string, Promise<Entry>>();
const MAX_ENTRIES = 40;

export async function ownerFromBearer(request: Request): Promise<boolean> {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return false;
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data.user) return false;
  return isTubeXOwner(data.user);
}

function cacheKey(name: string, request: Request) {
  const url = new URL(request.url);
  const params = [...url.searchParams.entries()].filter(([k]) => k !== "t" && k !== "fresh").sort(([a], [b]) => a.localeCompare(b));
  return `${name}?${params.map(([k, v]) => `${k}=${v}`).join("&")}`;
}

async function toEntry(res: Response): Promise<Entry> {
  return { at: Date.now(), body: await res.text(), status: res.status, contentType: res.headers.get("content-type") || "application/json" };
}

function send(e: Entry, state: "hit" | "miss" | "bypass") {
  return new Response(e.body, {
    status: e.status,
    headers: { "Content-Type": e.contentType, "Cache-Control": "no-store", "X-TubeX-Cache": state, "X-TubeX-Cache-Age": String(Math.round((Date.now() - e.at) / 1000)) },
  });
}

export async function cachedOwnerReport(
  name: string,
  request: Request,
  ttlMs: number,
  build: (request: Request) => Promise<Response>,
  authorize: (request: Request) => Promise<boolean> = ownerFromBearer,
): Promise<Response> {
  if (!(await authorize(request).catch(() => false))) return build(request);
  const key = cacheKey(name, request);
  const fresh = new URL(request.url).searchParams.has("fresh");
  const hit = store.get(key);
  if (!fresh && hit && Date.now() - hit.at < ttlMs) return send(hit, "hit");
  let job = pending.get(key);
  if (!job) {
    job = build(request).then(toEntry).finally(() => pending.delete(key));
    pending.set(key, job);
  }
  const entry = await job;
  if (entry.status === 200) {
    store.set(key, entry);
    if (store.size > MAX_ENTRIES) store.delete(store.keys().next().value as string);
  }
  return send(entry, fresh ? "bypass" : "miss");
}
