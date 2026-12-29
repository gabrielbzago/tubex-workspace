import { waitTurn } from "@/lib/resend-send";

/**
 * [29/12/2026] Cota diária do Resend, dividida entre TODOS os e-mails da conta (conquistas, campanhas,
 * cancelamentos, testes e avisos). No plano grátis são 100 por dia e o dia vira à 0h UTC (21h de Brasília).
 * Se mudar de plano, defina RESEND_DAILY_LIMIT na Vercel (0 = sem limite por dia).
 */
/** Ninguém passa daqui: sobra para avisos de cancelamento e testes. */
export const RESERVE_SYSTEM = 5;
/** Campanha e conquista comum param antes, para um marco importante ainda sair no mesmo dia. */
export const RESERVE_URGENT = 15;

export function resendDailyLimit() {
  const raw = String(process.env.RESEND_DAILY_LIMIT ?? "").trim();
  const value = raw === "" ? 100 : Number(raw);
  return !Number.isFinite(value) || value < 0 ? 100 : value === 0 ? Infinity : Math.floor(value);
}

export type ResendBudget = { limit: number; used: number; remaining: number };

/** null = não deu para saber quanto já foi usado hoje. */
export async function resendBudget(): Promise<ResendBudget | null> {
  const limit = resendDailyLimit();
  if (limit === Infinity) return { limit, used: 0, remaining: Infinity };
  try {
    const today = new Date().toISOString().slice(0, 10);
    let counted = 0, header = 0, after = "";
    for (let page = 0; page < 20; page++) {
      await waitTurn();
      const response = await fetch(`https://api.resend.com/emails?limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`, { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY || ""}` }, cache: "no-store" });
      if (!response.ok) return null;
      // Só o plano grátis manda este cabeçalho: é o consumo oficial do dia (inclui e-mails recebidos).
      header = Math.max(header, Number(response.headers.get("x-resend-daily-quota")) || 0);
      const payload: any = await response.json();
      const rows: any[] = Array.isArray(payload?.data) ? payload.data : [];
      const fromToday = rows.filter((row) => String(row.created_at || "").slice(0, 10) === today).length;
      counted += fromToday;
      if (!payload?.has_more || !rows.length || fromToday < rows.length || counted >= limit) break;
      after = String(rows[rows.length - 1].id);
    }
    const used = Math.max(counted, header);
    return { limit, used, remaining: Math.max(0, limit - used) };
  } catch { return null; }
}
