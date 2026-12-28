/**
 * Marcos de conquista do canal (inscritos, visualizações e vídeos). Sem dependências de servidor:
 * pode ser usado na tela e nas rotas.
 *
 * Os marcos são gerados por faixas: de perto no começo do canal e mais espaçados conforme ele cresce,
 * para um canal grande não receber e-mail todo dia. O servidor grava no achievement_catalog os que
 * faltarem (ensureMilestoneCatalog em lib/tubex-achievements.ts), então não é preciso rodar SQL.
 */
export type ChannelMetric = "subscriber_count" | "total_views" | "video_count";
export const CHANNEL_METRICS: ChannelMetric[] = ["subscriber_count", "total_views", "video_count"];

export type Milestone = {
  code: string; title: string; description: string; category: string; metric: ChannelMetric;
  threshold: number; tier: "bronze" | "silver" | "gold" | "platinum"; points: number; importance: "standard" | "important";
};

/** Marcos soltos + faixas [até, de quanto em quanto]. */
type Plan = { singles: number[]; ranges: [number, number][] };

const PLANS: Record<ChannelMetric, Plan> = {
  // 1.000 em 1.000 até 10 mil; 5 mil em 5 mil até 100 mil; 50 mil em 50 mil até 1 milhão...
  subscriber_count: { singles: [10, 50, 100, 250, 500, 750, 1_000], ranges: [[10_000, 1_000], [100_000, 5_000], [1_000_000, 50_000], [10_000_000, 500_000], [100_000_000, 10_000_000]] },
  // 50 mil em 50 mil até 1 milhão; depois os degraus aumentam.
  total_views: { singles: [100, 500, 1_000, 5_000, 10_000, 25_000, 50_000], ranges: [[1_000_000, 50_000], [5_000_000, 250_000], [10_000_000, 500_000], [50_000_000, 2_500_000], [100_000_000, 5_000_000], [1_000_000_000, 50_000_000], [10_000_000_000, 1_000_000_000]] },
  video_count: { singles: [1, 5, 10, 25, 50, 75, 100, 150, 200, 250, 300, 400, 500, 750, 1_000, 1_500, 2_000, 3_000, 5_000, 10_000], ranges: [] },
};

function thresholds({ singles, ranges }: Plan) {
  const values = [...singles];
  for (const [until, step] of ranges) {
    for (let next = values[values.length - 1] + step; next <= until; next += step) values.push(next);
  }
  return values;
}

/** 6000 → "6.000"; 15000 → "15 mil"; 1500000 → "1,5 milhão". */
export function milestoneNumber(value: number) {
  const br = (n: number) => new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 }).format(n);
  if (value >= 1e9) return `${br(value / 1e9)} ${value < 2e9 ? "bilhão" : "bilhões"}`;
  if (value >= 1e6) return `${br(value / 1e6)} ${value < 2e6 ? "milhão" : "milhões"}`;
  if (value >= 10_000 && value % 1000 === 0) return `${br(value / 1000)} mil`;
  return br(value);
}

const TIERS: Record<ChannelMetric, [number, number, number]> = {
  subscriber_count: [500, 1_000, 10_000],
  total_views: [10_000, 100_000, 1_000_000],
  video_count: [50, 100, 500],
};
const POINTS = { bronze: 25, silver: 50, gold: 100, platinum: 250 };

function build(metric: ChannelMetric, threshold: number): Milestone {
  const [silver, gold, platinum] = TIERS[metric];
  const tier = threshold >= platinum ? "platinum" : threshold >= gold ? "gold" : threshold >= silver ? "silver" : "bronze";
  const n = milestoneNumber(threshold);
  const of = threshold >= 1e6 ? "de " : "";
  const base = { metric, threshold, tier, points: POINTS[tier] } as const;
  if (metric === "subscriber_count") return { ...base, code: `subs_${threshold}`, category: "subscribers", title: `${n} ${of}inscritos`, description: `Seu canal alcançou ${n} ${of}inscritos.`, importance: "important" };
  if (metric === "total_views") return { ...base, code: `views_${threshold}`, category: "views", title: `${n} ${of}visualizações`, description: `Seu canal alcançou ${n} ${of}visualizações acumuladas.`, importance: threshold >= 50_000 ? "important" : "standard" };
  const one = threshold === 1;
  return { ...base, code: `videos_${threshold}`, category: "publishing", title: one ? "Primeiro vídeo publicado" : `${n} vídeos publicados`, description: one ? "Você publicou o primeiro vídeo do canal." : `Você publicou ${n} vídeos.`, importance: threshold >= 100 ? "important" : "standard" };
}

export const MILESTONES: Milestone[] = CHANNEL_METRICS.flatMap((metric) => thresholds(PLANS[metric]).map((value) => build(metric, value)));

/** Há algum marco entre o valor anterior (exclusivo) e o atual (inclusivo)? */
export function crossedMilestone(metric: ChannelMetric, before: number, now: number) {
  return MILESTONES.some((m) => m.metric === metric && m.threshold > before && m.threshold <= now);
}

/** Marco que o canal já tinha quando foi conferido: não sabemos o dia em que aconteceu. */
export const isRetroactive = (item: any) => item?.evidence?.retroactive === true;

const CATEGORY_WEIGHT: Record<string, number> = { subscriber_count: 2, total_views: 1 };

/** Conquista em destaque: a mais recente com data conhecida; no empate, inscritos e o maior marco. */
export function pickFeatured<T extends { metric: string; threshold: number; unlocked_at: string | null }>(items: T[]): T | undefined {
  // Marcos retroativos são gravados juntos, com milissegundos de diferença: a data não desempata.
  const time = (item: T) => (isRetroactive(item) ? 0 : new Date(item.unlocked_at || 0).getTime());
  return [...items].sort((a, b) => time(b) - time(a)
    || (CATEGORY_WEIGHT[b.metric] || 0) - (CATEGORY_WEIGHT[a.metric] || 0)
    || Number(b.threshold) - Number(a.threshold))[0];
}
