/**
 * Pacotes de créditos avulsos do TubeX AI (compra única, não é assinatura).
 * Arquivo sem dependências de servidor: pode ser importado pelo chat e pelas rotas.
 *
 * v20 (2026-12-04): preço por crédito sempre acima do Start (25/dia + 300/mês ≈ 1.050
 * créditos por R$ 19,90 ≈ R$ 0,019) e acima do pior custo real (≈ R$ 0,02 por crédito
 * quando a resposta cai na reserva paga da OpenAI). Pacote não entra no teto de uso
 * justo do plano, então o preço sozinho precisa cobrir o custo.
 *   300  = R$ 9,90  → R$ 0,033/crédito
 *   1000 = R$ 29,90 → R$ 0,030/crédito (era R$ 24,90)
 *   3000 = R$ 69,90 → R$ 0,023/crédito (era R$ 59,90)
 *
 * Price IDs são opcionais. Sem STRIPE_PRICE_AI_PACK_* o checkout cria o preço
 * na hora (price_data) com o valor abaixo. Se você criou os Prices na Stripe,
 * atualize o valor lá também (o webhook só avisa no log quando difere).
 */
export type AICreditPack = {
  id: "pack_300" | "pack_1000" | "pack_3000";
  name: string;
  credits: number;
  amountCents: number;
  currency: "brl";
  highlight?: string;
  envPriceKey: string;
};

export const AI_CREDIT_PACKS: AICreditPack[] = [
  { id: "pack_300", name: "Pacote Essencial", credits: 300, amountCents: 990, currency: "brl", envPriceKey: "STRIPE_PRICE_AI_PACK_300" },
  { id: "pack_1000", name: "Pacote Criador", credits: 1000, amountCents: 2990, currency: "brl", highlight: "Mais escolhido", envPriceKey: "STRIPE_PRICE_AI_PACK_1000" },
  { id: "pack_3000", name: "Pacote Estúdio", credits: 3000, amountCents: 6990, currency: "brl", highlight: "Melhor valor", envPriceKey: "STRIPE_PRICE_AI_PACK_3000" },
];

export function findCreditPack(id: unknown) {
  return AI_CREDIT_PACKS.find(pack => pack.id === String(id || "").trim()) || null;
}

export function formatBRL(cents: number) {
  return (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

/** Próximo plano sugerido no upgrade: créditos por dia (chat) e no mês (thumbnails e imagens). */
export const AI_UPGRADE_PATH: Record<string, { plan: string; label: string; credits: number; perDay: number } | null> = {
  free: { plan: "start", label: "Start", credits: 300, perDay: 25 },
  start: { plan: "pro", label: "Pro", credits: 1000, perDay: 60 },
  member: { plan: "pro", label: "Pro", credits: 1000, perDay: 60 },
  pro: { plan: "expert", label: "Expert", credits: 2500, perDay: 110 },
  expert: null,
  legend: null,
  owner: null,
};
