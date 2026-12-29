/**
 * [29/12/2026] Envio único para o Resend, com ritmo e nova tentativa.
 *
 * O Resend aceita 10 requisições por segundo na conta inteira (site + qualquer outro envio) e responde
 * 429 no que passar disso. Aqui cada processo envia no máximo 4 por segundo e, se ainda assim vier 429,
 * espera e tenta de novo. O 429 nunca é entregue, então repetir não duplica o e-mail; nas falhas de rede
 * e 5xx só repete quando há Idempotency-Key.
 */
const GAP_MS = 250;
let nextSlot = 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitTurn() {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + GAP_MS;
  if (slot > now) await sleep(slot - now);
}

export type ResendResult = {
  ok: boolean; status: number; data: any; error: string;
  /** Barrado por limite: nada foi enviado e pode ser tentado mais tarde. */
  rateLimited: boolean;
  /** Cota diária ou mensal esgotada: insistir agora não adianta. */
  quotaExceeded: boolean;
};

export async function resendPost(path: "/emails" | "/emails/batch", body: unknown, options: { idempotencyKey?: string; maxWaitMs?: number } = {}): Promise<ResendResult> {
  const started = Date.now();
  const maxWaitMs = options.maxWaitMs ?? 6_000;
  for (let attempt = 0; ; attempt++) {
    await waitTurn();
    let result: ResendResult;
    let retryAfterMs = 0;
    try {
      const response = await fetch(`https://api.resend.com${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY || ""}`, "Content-Type": "application/json",
          ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
        },
        body: JSON.stringify(body), cache: "no-store",
      });
      const data: any = await response.json().catch(() => ({}));
      const quotaExceeded = !response.ok && /quota/i.test(`${data?.name || ""} ${data?.message || ""}`);
      retryAfterMs = Math.max(0, Number(response.headers.get("retry-after")) || 0) * 1000;
      result = { ok: response.ok, status: response.status, data, error: response.ok ? "" : String(data?.message || `resend_http_${response.status}`), rateLimited: response.status === 429, quotaExceeded };
    } catch (error: any) {
      result = { ok: false, status: 0, data: {}, error: String(error?.message || "resend_network_error"), rateLimited: false, quotaExceeded: false };
    }
    if (result.ok || result.quotaExceeded) return result;
    const retryable = result.rateLimited || (Boolean(options.idempotencyKey) && (result.status === 0 || result.status >= 500));
    // O sorteio evita que dois processos barrados juntos voltem no mesmo instante.
    const wait = Math.max(retryAfterMs, 700 * 2 ** attempt) + Math.floor(Math.random() * 500);
    if (!retryable || Date.now() - started + wait > maxWaitMs) return result;
    await sleep(wait);
  }
}

/** Último evento do e-mail no Resend (delivered, bounced, suppressed...). Vazio se não der para ler. */
export async function resendLastEvent(id: string): Promise<string> {
  try {
    await waitTurn();
    const response = await fetch(`https://api.resend.com/emails/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY || ""}` }, cache: "no-store" });
    const data: any = await response.json().catch(() => ({}));
    return response.ok ? String(data?.last_event || "") : "";
  } catch { return ""; }
}
