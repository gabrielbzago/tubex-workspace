"use client";
import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import { Activity, AlertTriangle, CheckCircle2, Clock3, CreditCard, Flame, Gauge, Info, Moon, RefreshCw, Search, Sparkles, TrendingUp, UserRoundX, Users, XCircle } from "lucide-react";

type ModuleUsage = { key: string; name: string; count: number; lastUsedAt: string; siteCount: number; extensionCount: number; unknownSourceCount: number };
type UsageSession = { id: string; startedAt: string; lastActivityAt: string; actions: number; modules: { name: string; count: number }[] };
type UsageEvent = { at: string; eventName: string; label: string; module: string; surface: string; sessionId: string | null };
type PaymentEvent = { eventName: string; label: string; at: string; plan: string | null; source: string | null };
type Status = "new" | "active" | "at_risk" | "inactive" | "canceled";
// [uso do site 2026-12-08] Uso separado por origem (site x extensão), com IA por ferramenta.
type SurfaceTool = { name: string; actions: number; opens: number; actions30: number; lastAt: string | null };
type SurfaceBase = { actions: number; actions30: number; opens: number; logins: number; lastActionAt: string | null; lastOpenAt: string | null; lastLoginAt: string | null; activeDays: number; tools: SurfaceTool[]; lastAt: string | null };
type UsageBySurface = {
  site: SurfaceBase & { ai: { requests: number; ok: number; credits: number; credits30: number; lastAt: string | null; tools: { name: string; requests: number; ok: number; credits: number; credits30: number; lastAt: string | null }[] } };
  extension: SurfaceBase & { installs: number; lastSignalAt: string | null; ai: { requests: number; requests30: number; lastDay: string | null; lastAt: string | null; tools: { name: string; requests: number; requests30: number; days: number; lastDay: string | null; lastAt: string | null }[] } };
  mainSurface: "site" | "extension" | "both" | "none";
};
type Tier = "hot" | "warm" | "cold";
type Account = {
  id: string; name: string; email: string; plan: string; billingStatus: string; status: Status; statusReasons: string[];
  isSubscriber: boolean; isOwner?: boolean; currentSubscriber: boolean; formerSubscriber: boolean; linkedEmails: number;
  emails?: { email: string; via: string; used?: boolean }[];
  probableLinks?: { email: string; name: string; plan: string; currentSubscriber: boolean; lastActivityAt: string | null; lastActionAt: string | null; actions30: number; extension: string; used: boolean; via: string }[];
  activityVia?: string | null;
  cancelScheduled?: boolean; cancelScheduledAt?: string | null; accessUntil?: string | null; stripeStatus?: string | null;
  usageBySurface?: UsageBySurface;
  lastActionAt?: string | null; lastOpenAt?: string | null; usageSignal?: "action" | "open" | "login" | "sync_only" | "none"; actions30Real?: number;
  extension?: { state: "none" | "active" | "silent" | "uninstalled"; installs: number; lastSeen: string | null; silentDays: number | null; uninstalledAt: string | null; version: string | null };
  createdAt: string | null; subscribedAt: string | null; canceledAt: string | null; cancellationRequestedAt?: string | null; cancellationStatus?: string | null; cancelReason: string | null;
  cancelCode: string | null; cancelLabel: string | null; cancelComment: string | null;
  quotaHits: number; quotaHits30: number; lastQuotaAt: string | null; quotaFeatures: { name: string; count: number }[];
  upgradeClicks: number; checkoutStarts: number; paymentFailures: number;
  propensity: number; propensityTier: Tier | null; propensityFactors: { label: string; points: number }[];
  subscribeDrivers: { quotaHitsBefore: number; actionsBefore?: number; activeDaysBefore?: number; firstUseAt?: string | null; lastUseAt?: string | null; daysFromSignupToSubscribe?: number | null; topModules: { name: string; count: number }[] };
  daysSinceActivity: number | null; hoursSinceActivity: number | null;
  firstLoginAt: string | null; lastLoginAt: string | null; lastActivityAt: string | null; lastResource: string | null;
  loginCount: number; returned: boolean; returnCount: number; activeDays: number; activeDays30: number; searchCount: number;
  totalActions: number; actions30: number; highUse: boolean; modules: ModuleUsage[]; usageTimeline: UsageEvent[]; sessions: UsageSession[]; paymentJourney: PaymentEvent[];
};

const fmt = (value: string | null) => value ? new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" }).format(new Date(value)) : "Sem registro";
const fmtDay = (value: string | null) => value ? new Intl.DateTimeFormat("pt-BR", { dateStyle: "short" }).format(new Date(value)) : "—";
const elapsed = (hours: number | null, days: number | null) => {
  if (hours === null || days === null) return "Sem atividade registrada";
  if (hours < 1) return "há menos de 1 hora";
  if (hours < 24) return `há ${hours} hora${hours === 1 ? "" : "s"}`;
  if (days === 1) return "há 1 dia";
  return `há ${days} dias`;
};
const n = (value: number) => new Intl.NumberFormat("pt-BR").format(value);
const pct = (part: number, total: number) => total ? `${Math.round((part / total) * 100)}%` : "0%";
const DAY = 86400000;

// Cada status com o significado e os parâmetros exatos que o calculam (mesmas regras da API).
const STATUS: Record<Status, { label: string; color: string; Icon: any; meaning: string; rule: string; tone: string }> = {
  new: { label: "Novo", color: "#38BDF8", Icon: Sparkles, tone: "bg-sky-500/10 text-sky-600 dark:text-sky-400",
    meaning: "Assinou há poucos dias e ainda não usou. Vale um e-mail de boas-vindas.", rule: "Assinatura válida há até 7 dias, sem uso, login ou IA depois de assinar." },
  active: { label: "Ativo", color: "#22C55E", Icon: CheckCircle2, tone: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
    meaning: "Usa o TubeX com frequência. É a base saudável.", rule: "Teve evento de uso nos últimos 7 dias. Para assinantes, sem pagamento pendente." },
  at_risk: { label: "Em risco", color: "#F5B82E", Icon: AlertTriangle, tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
    meaning: "Ainda usou no último mês, mas o uso está caindo ou o pagamento travou.", rule: "Último evento de uso há mais de 7 e até 30 dias, ou pagamento pendente (past_due)." },
  inactive: { label: "Inativo", color: "#F97316", Icon: Moon, tone: "bg-orange-500/10 text-orange-600 dark:text-orange-400",
    meaning: "Parou de usar. Para assinante, é o risco mais alto de cancelar.", rule: "Nenhum uso de recurso nos últimos 30 dias (ou nunca usou)." },
  canceled: { label: "Cancelado", color: "#F43F5E", Icon: UserRoundX, tone: "bg-rose-500/10 text-rose-600 dark:text-rose-400",
    meaning: "Já foi assinante e não tem assinatura válida hoje.", rule: "Evento de cancelamento do Stripe, ou status canceled/inactive em uma conta que já teve assinatura." },
};
const TIER: Record<Tier, { label: string; color: string; Icon: any; rule: string }> = {
  hot: { label: "Quente", color: "#F97316", Icon: Flame, rule: "50 a 100: uso recente/frequente e/ou sinais de compra fortes." },
  warm: { label: "Morno", color: "#EAB308", Icon: TrendingUp, rule: "25 a 49: algum uso recente ou intenção de compra identificada." },
  cold: { label: "Frio", color: "#38BDF8", Icon: Moon, rule: "Abaixo de 25: sem uso recente relevante e poucos sinais de compra." },
};
const SCORE_RULES: [string, string][] = [
  ["Bateu o limite do plano nos últimos 30 dias", "+25 (1 ou 2 vezes) · +35 (3 ou mais)"],
  ["Abriu o checkout e não concluiu (30 dias)", "+25 (ou +10 se foi há mais tempo)"],
  ["Clicou em assinar ou no aviso de upgrade (30 dias)", "+15"],
  ["Viu a página de planos ou o aviso de upgrade (30 dias)", "+5"],
  ["Dias ativos nos últimos 30", "+10 (2 a 4) · +15 (5 a 9) · +20 (10 ou mais)"],
  ["Ações nos últimos 30 dias", "+10 (30+) · +15 (100+) · +20 (300+) · +25 (1.000+)"],
  ["Atividade nas últimas 24 horas", "+20 · uso na semana +10"],
  ["Já foi assinante", "+5"],
  ["Sem uso há mais de 30 dias", "−20"],
];
const CATEGORICAL = ["#F2C94C", "#38BDF8", "#A78BFA", "#34D399", "#FB7185", "#F97316"];

type Slice = { key: string; label: string; value: number; color: string; Icon?: any };

function Donut({ title, subtitle, slices, centerLabel, onSelect, selected }: { title: string; subtitle: string; slices: Slice[]; centerLabel: string; onSelect?: (key: string) => void; selected?: string }) {
  const [hover, setHover] = useState<string | null>(null);
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const size = 168, stroke = 22, r = (size - stroke) / 2, c = 2 * Math.PI * r;
  const gap = total > 0 && slices.filter((s) => s.value > 0).length > 1 ? 3 : 0; // espaço de superfície entre fatias
  let offset = 0;
  const active = slices.find((slice) => slice.key === hover);
  return <section className="tx-surface flex flex-col rounded-2xl p-5">
    <h3 className="text-sm font-black">{title}</h3>
    <p className="mt-1 text-[11px] leading-5 text-[var(--tx-muted)]">{subtitle}</p>
    <div className="mt-4 flex flex-1 flex-col items-center gap-5 sm:flex-row sm:items-center">
      <div className="relative shrink-0" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${title}: ${slices.map((s) => `${s.label} ${s.value}`).join(", ")}`}>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--tx-surface-2)" strokeWidth={stroke}/>
          {total > 0 && slices.map((slice) => {
            if (!slice.value) return null;
            const length = (slice.value / total) * c;
            const dash = Math.max(0, length - gap);
            const element = <circle key={slice.key} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={slice.color} strokeWidth={hover === slice.key || selected === slice.key ? stroke + 4 : stroke}
              strokeDasharray={`${dash} ${c - dash}`} strokeDashoffset={-offset} transform={`rotate(-90 ${size / 2} ${size / 2})`}
              className="cursor-pointer transition-[stroke-width]" onMouseEnter={() => setHover(slice.key)} onMouseLeave={() => setHover(null)} onClick={() => onSelect?.(slice.key)}>
              <title>{`${slice.label}: ${n(slice.value)} (${pct(slice.value, total)})`}</title>
            </circle>;
            offset += length;
            return element;
          })}
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-2xl font-black tabular-nums">{n(active ? active.value : total)}</span>
          <span className="max-w-[96px] text-[10px] font-bold leading-4 text-[var(--tx-muted)]">{active ? `${active.label} · ${pct(active.value, total)}` : centerLabel}</span>
        </div>
      </div>
      <ul className="w-full min-w-0 space-y-1.5">
        {slices.map((slice) => <li key={slice.key}>
          <button type="button" onClick={() => onSelect?.(slice.key)} onMouseEnter={() => setHover(slice.key)} onMouseLeave={() => setHover(null)}
            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-[var(--tx-surface-2)] ${selected === slice.key ? "bg-[var(--tx-surface-2)] ring-1 ring-[var(--tx-accent)]" : ""}`}>
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: slice.color }}/>
            {slice.Icon && <slice.Icon size={13} className="shrink-0 text-[var(--tx-muted)]"/>}
            <span className="min-w-0 flex-1 truncate font-semibold">{slice.label}</span>
            <span className="font-black tabular-nums">{n(slice.value)}</span>
            <span className="w-9 text-right tabular-nums text-[var(--tx-muted)]">{pct(slice.value, total)}</span>
          </button>
        </li>)}
      </ul>
    </div>
  </section>;
}

function Kpi({ title, value, hint, Icon }: { title: string; value: string; hint: string; Icon: any }) {
  return <div className="tx-surface rounded-2xl p-4">
    <div className="flex items-center justify-between text-[var(--tx-muted)]"><span className="text-[10px] font-black uppercase tracking-[.12em]">{title}</span><Icon size={16}/></div>
    <p className="mt-3 text-2xl font-black tabular-nums">{value}</p>
    <p className="mt-1 text-[11px] leading-4 text-[var(--tx-muted)]">{hint}</p>
  </div>;
}

function Meter({ label, value, total, color, note }: { label: string; value: number; total: number; color: string; note?: string }) {
  const ratio = total ? Math.min(1, value / total) : 0;
  return <div>
    <div className="flex items-baseline justify-between gap-2 text-xs"><span className="font-semibold">{label}</span><span className="tabular-nums"><b>{n(value)}</b> <span className="text-[var(--tx-muted)]">de {n(total)} · {pct(value, total)}</span></span></div>
    <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[var(--tx-surface-2)]"><div className="h-full rounded-full" style={{ width: `${ratio * 100}%`, background: color }}/></div>
    {note && <p className="mt-1 text-[10px] text-[var(--tx-muted)]">{note}</p>}
  </div>;
}

function StatusPill({ status }: { status: Status }) {
  const s = STATUS[status];
  return <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 font-bold text-[var(--tx-text)]" style={{ background: `color-mix(in srgb, ${s.color} 16%, transparent)` }}><s.Icon size={12} style={{ color: s.color }}/>{s.label}</span>;
}
const SIGNAL_LABEL: Record<string, [string, string]> = {
  action: ["Uso real", "#22C55E"], open: ["Só abriu", "#EAB308"], login: ["Só login", "#EAB308"],
  sync_only: ["Só extensão ligada", "#F97316"], none: ["Sem uso", "#F43F5E"],
};
const EXT_LABEL: Record<string, [string, string]> = {
  active: ["Extensão instalada", "#22C55E"], silent: ["Extensão sem sinal", "#F97316"], uninstalled: ["Desinstalou", "#F43F5E"], none: ["Sem extensão", "#98a1ab"],
};
const MAIN_SURFACE: Record<string, [string, string]> = {
  site: ["Usa pelo site", "#0EA5E9"], extension: ["Usa pela extensão", "#8B5CF6"], both: ["Usa site e extensão", "#14B8A6"], none: ["Sem uso", "#98a1ab"],
};
/** Linha curta da tabela: ações, IA e última atividade de cada lado. */
function SurfaceMini({ row }: { row: Account }) {
  const u = row.usageBySurface;
  if (!u) return null;
  const line = (label: string, color: string, actions: number, ai: number, last: string | null) =>
    <div className="mt-1 text-[10px] text-[var(--tx-muted)]"><b style={{ color }}>{label}:</b> {n(actions)} ações · {n(ai)} IA · {last ? fmtDay(last) : "nunca"}</div>;
  return <>{line("Site", "#0EA5E9", u.site.actions, u.site.ai.requests, u.site.lastAt)}{line("Extensão", "#8B5CF6", u.extension.actions, u.extension.ai.requests, u.extension.lastAt)}</>;
}
/** Detalhe: site e extensão lado a lado, com ferramentas, quantidade, última vez e IA. */
function SurfaceDetail({ row }: { row: Account }) {
  const u = row.usageBySurface;
  if (!u) return null;
  const toolList = (tools: SurfaceTool[]) => tools.length
    ? <ul className="mt-2 space-y-1">{tools.map((t) => <li key={t.name} className="flex justify-between gap-2 text-[11px]"><span>{t.name}<span className="block text-[10px] text-[var(--tx-muted)]">{t.actions ? `${n(t.actions)} usos` : "só abriu"}{t.opens ? ` · ${n(t.opens)} aberturas` : ""} · última {fmt(t.lastAt)}</span></span><b className="tabular-nums">{n(t.actions || t.opens)}x</b></li>)}</ul>
    : <p className="mt-2 text-[11px] text-[var(--tx-muted)]">Nenhuma ferramenta registrada.</p>;
  const stat = (label: string, value: string) => <div className="rounded-lg bg-[var(--tx-surface-2)] p-2"><p className="text-[10px] font-bold text-[var(--tx-muted)]">{label}</p><p className="mt-0.5 text-xs font-semibold">{value}</p></div>;
  return <>
    <h3 className="mb-3 mt-5 text-sm font-black">Site x extensão · onde a pessoa usa</h3>
    <div className="grid gap-3 lg:grid-cols-2">
      <div className="rounded-xl border border-[var(--tx-border)] p-4" style={{ borderTopColor: "#0EA5E9", borderTopWidth: 3 }}>
        <p className="text-xs font-black">Site (tubexai.com.br)</p>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">{stat("Ações", `${n(u.site.actions)} (${n(u.site.actions30)} em 30d)`)}{stat("Aberturas de tela", n(u.site.opens))}{stat("Dias ativos", n(u.site.activeDays))}{stat("Último login no site", fmt(u.site.lastLoginAt))}{stat("Última ação", fmt(u.site.lastActionAt))}{stat("Última atividade", fmt(u.site.lastAt))}</div>
        <p className="mt-3 text-[11px] font-black">Ferramentas e telas</p>{toolList(u.site.tools)}
        <p className="mt-3 text-[11px] font-black">IA no site · {n(u.site.ai.requests)} pedidos ({n(u.site.ai.ok)} ok) · {n(u.site.ai.credits)} créditos ({n(u.site.ai.credits30)} em 30d)</p>
        {u.site.ai.tools.length ? <ul className="mt-2 space-y-1">{u.site.ai.tools.map((t) => <li key={t.name} className="flex justify-between gap-2 text-[11px]"><span>{t.name}<span className="block text-[10px] text-[var(--tx-muted)]">{n(t.requests)} pedidos · {n(t.credits)} créditos · última {fmt(t.lastAt)}</span></span><b className="tabular-nums">{n(t.requests)}x</b></li>)}</ul> : <p className="mt-2 text-[11px] text-[var(--tx-muted)]">{u.site.ai.lastAt ? `Usou créditos de IA (último em ${fmt(u.site.ai.lastAt)}), mas sem detalhe por ferramenta.` : "Nenhum uso de IA no site."}</p>}
      </div>
      <div className="rounded-xl border border-[var(--tx-border)] p-4" style={{ borderTopColor: "#8B5CF6", borderTopWidth: 3 }}>
        <p className="text-xs font-black">Extensão do Chrome</p>
        <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">{stat("Ações", `${n(u.extension.actions)} (${n(u.extension.actions30)} em 30d)`)}{stat("Aberturas de módulo", n(u.extension.opens))}{stat("Dias ativos", n(u.extension.activeDays))}{stat("Instalações", `${n(u.extension.installs)}${row.extension?.state === "uninstalled" ? " · desinstalada" : ""}`)}{stat("Última ação", fmt(u.extension.lastActionAt))}{stat("Último sinal automático", fmt(u.extension.lastSignalAt))}</div>
        <p className="mt-3 text-[11px] font-black">Ferramentas e módulos</p>{toolList(u.extension.tools)}
        <p className="mt-3 text-[11px] font-black">IA na extensão · {n(u.extension.ai.requests)} pedidos ({n(u.extension.ai.requests30)} em 30d){u.extension.ai.lastDay ? ` · último dia ${u.extension.ai.lastDay.split("-").reverse().join("/")}` : ""}</p>
        {u.extension.ai.tools.length ? <ul className="mt-2 space-y-1">{u.extension.ai.tools.map((t) => <li key={t.name} className="flex justify-between gap-2 text-[11px]"><span>{t.name}<span className="block text-[10px] text-[var(--tx-muted)]">{n(t.requests)} pedidos em {n(t.days)} dias · última {t.lastAt ? fmt(t.lastAt) : t.lastDay || "—"}</span></span><b className="tabular-nums">{n(t.requests)}x</b></li>)}</ul> : <p className="mt-2 text-[11px] text-[var(--tx-muted)]">Nenhum uso de IA na extensão registrado.</p>}
        <p className="mt-2 text-[10px] text-[var(--tx-muted)]">A IA da extensão é contada por dia e por tipo (texto ou imagem), sem créditos.</p>
      </div>
    </div>
  </>;
}
function SignalTags({ row }: { row: Account }) {
  const sig = row.usageSignal ? SIGNAL_LABEL[row.usageSignal] : null;
  const ext = row.extension ? EXT_LABEL[row.extension.state] : null;
  if (!sig && !ext) return null;
  const tag = (label: string, color: string, title?: string) => <span title={title} className="inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-bold" style={{ background: `color-mix(in srgb, ${color} 14%, transparent)`, color }}><span className="h-1.5 w-1.5 rounded-full" style={{ background: color }}/>{label}</span>;
  return <div className="mt-1.5 flex flex-wrap gap-1">
    {sig && tag(sig[0], sig[1], "Últimos 7 dias. Ação real = pesquisa, análise, IA ou clique. Sincronização automática da extensão não conta.")}
    {row.usageBySurface && row.usageBySurface.mainSurface !== "none" && tag(MAIN_SURFACE[row.usageBySurface.mainSurface][0], MAIN_SURFACE[row.usageBySurface.mainSurface][1], "Onde a pessoa mais usa o TubeX: ações e pedidos de IA no site x na extensão (180 dias).")}
    {ext && row.extension!.state !== "none" && tag(row.extension!.state === "uninstalled" && row.extension!.uninstalledAt ? `Desinstalou ${fmtDay(row.extension!.uninstalledAt)}` : row.extension!.state === "silent" ? `Extensão sem sinal há ${row.extension!.silentDays}d` : ext[0], ext[1])}
  </div>;
}
/** E-mails da conta e contas prováveis (mesmo nome completo), com "em uso" / "sem uso". */
function EmailList({ row, full = false }: { row: Account; full?: boolean }) {
  const own = row.emails?.length ? row.emails : [{ email: row.email, via: "principal", used: undefined }];
  const links = row.probableLinks || [];
  const use = (used?: boolean) => used === undefined ? null : <span className={`ml-1 rounded-full px-1.5 py-px text-[9px] font-black uppercase ${used ? "bg-emerald-500/15 text-emerald-500" : "bg-[var(--tx-surface-2)] text-[var(--tx-muted)]"}`}>{used ? "em uso" : "sem uso"}</span>;
  return <div className={`mt-1 space-y-0.5 text-[var(--tx-muted)] ${full ? "text-xs" : ""}`}>
    {own.map((e) => <div key={e.email} className="break-all">{e.email}{(own.length > 1 || links.length) ? use(e.used) : null}{full && e.via !== "principal" ? <span className="ml-1 text-[10px]">({e.via})</span> : null}</div>)}
    {links.map((l) => <div key={l.email} className="break-all" title={`Mesmo nome completo: ${l.name}. Vínculo provável, não confirmado.`}>
      <span className="text-[var(--tx-accent)]">↔</span> {l.email}{use(l.used)}<span className="ml-1 text-[10px]">provável · {l.currentSubscriber ? l.plan.toUpperCase() : "free"}{full && l.lastActivityAt ? ` · último uso ${fmt(l.lastActivityAt)}` : ""}</span>
    </div>)}
  </div>;
}

function TierPill({ tier, score }: { tier: Tier | null; score: number }) {
  if (!tier) return <span className="text-[var(--tx-muted)]">—</span>;
  const t = TIER[tier];
  return <span className="inline-flex items-center gap-1.5 whitespace-nowrap"><span className="h-2 w-2 rounded-full" style={{ background: t.color }}/><b>{t.label}</b><span className="tabular-nums text-[var(--tx-muted)]">{score}/100</span></span>;
}

export default function AdminSubscriberBehavior({ segment = "subscribers", selectedAccountKey }: { segment?: "subscribers" | "free"; selectedAccountKey?: string }) {
  const isFree = segment === "free";
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [historyMeta, setHistoryMeta] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showGuide, setShowGuide] = useState(false);

  async function load(fresh = false) {
    setLoading(true); setError("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Sessão expirada. Entre novamente.");
      const response = await fetch(`/api/admin/behavior?segment=${segment}${fresh ? "&fresh=1" : ""}`, { headers: { Authorization: `Bearer ${session.access_token}` }, cache: "no-store" });
      // A Vercel devolve texto ("An error occurred...") em timeout/500; não quebrar o JSON.parse.
      const raw = await response.text();
      let payload: any;
      try { payload = JSON.parse(raw); }
      catch { throw new Error(response.status === 504 ? "O servidor demorou demais para responder. Clique em Atualizar para tentar de novo." : `O servidor respondeu com erro (${response.status}). Tente atualizar em instantes.`); }
      if (!response.ok) throw new Error(payload.error === "forbidden" ? "Acesso restrito ao proprietário." : "Não foi possível carregar os dados de comportamento.");
      setAccounts(payload.accounts || []);
      setHistoryMeta(payload.meta || null);
    } catch (reason: any) { setError(reason.message || "Falha ao carregar os dados."); }
    finally { setLoading(false); }
  }
  useEffect(() => { setFilter("all"); setSelectedId(null); void load(); }, [segment]);
  useEffect(() => {
    if (!selectedAccountKey || !accounts.length) return;
    const target = selectedAccountKey.toLowerCase();
    const account = accounts.find((row) => row.id.toLowerCase() === target || row.email.toLowerCase() === target);
    if (!account) return;
    setSelectedId(account.id);
    requestAnimationFrame(() => document.getElementById("admin-subscriber-detail")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }, [selectedAccountKey, accounts]);

  const now = Date.now();
  const stats = useMemo(() => {
    const by = (status: Status) => accounts.filter((row) => row.status === status).length;
    const current = accounts.filter((row) => row.currentSubscriber);
    const planCounts = new Map<string, number>();
    for (const row of current) planCounts.set(row.plan.toUpperCase(), (planCounts.get(row.plan.toUpperCase()) || 0) + 1);
    const canceled = accounts.filter((row) => row.status === "canceled");
    const reasonCounts = new Map<string, number>();
    for (const row of canceled) { const key = row.cancelLabel || "Motivo não informado"; reasonCounts.set(key, (reasonCounts.get(key) || 0) + 1); }
    const reasons = [...reasonCounts.entries()].sort((a, b) => b[1] - a[1]);
    const reasonSlices = [...reasons.slice(0, 5), ...(reasons.length > 5 ? [["Outros", reasons.slice(5).reduce((sum, [, v]) => sum + v, 0)] as [string, number]] : [])];
    const quota30 = accounts.filter((row) => row.quotaHits30 > 0);
    const quotaEver = accounts.filter((row) => row.quotaHits > 0);
    const tiers = { hot: 0, warm: 0, cold: 0 } as Record<Tier, number>;
    for (const row of accounts) if (row.propensityTier) tiers[row.propensityTier]++;
    const newSubs30 = accounts.filter((row) => row.subscribedAt && now - Date.parse(row.subscribedAt) <= 30 * DAY).length;
    const canceled30 = accounts.filter((row) => row.canceledAt && now - Date.parse(row.canceledAt) <= 30 * DAY).length;
    const checkoutAbandon = accounts.filter((row) => !row.currentSubscriber && row.checkoutStarts > 0).length;
    const subsWithQuotaBefore = accounts.filter((row) => row.isSubscriber && row.subscribeDrivers.quotaHitsBefore > 0).length;
    return { new: by("new"), active: by("active"), at_risk: by("at_risk"), inactive: by("inactive"), canceled: by("canceled"), current, planCounts, reasonSlices, quota30, quotaEver, tiers, newSubs30, canceled30, checkoutAbandon, subsWithQuotaBefore };
  }, [accounts, now]);

  const statusSlices: Slice[] = (isFree ? (["active", "at_risk", "inactive", "canceled"] as Status[]) : (["new", "active", "at_risk", "inactive", "canceled"] as Status[]))
    .map((key) => ({ key, label: key === "canceled" && isFree ? "Ex-assinante" : STATUS[key].label, value: stats[key], color: STATUS[key].color, Icon: STATUS[key].Icon }));
  const tierSlices: Slice[] = (["hot", "warm", "cold"] as Tier[]).map((key) => ({ key: `tier:${key}`, label: TIER[key].label, value: stats.tiers[key], color: TIER[key].color, Icon: TIER[key].Icon }));
  const planSlices: Slice[] = [...stats.planCounts.entries()].sort((a, b) => b[1] - a[1]).map(([plan, value], index) => ({ key: `plan:${plan}`, label: plan, value, color: CATEGORICAL[index % CATEGORICAL.length] }));
  const reasonSlices: Slice[] = stats.reasonSlices.map(([label, value], index) => ({ key: `reason:${label}`, label, value, color: label === "Outros" ? "#64748B" : CATEGORICAL[index % CATEGORICAL.length] }));

  const applyFilter = (next: string) => {
    setFilter(next);
    setSelectedId(null);
    requestAnimationFrame(() => document.getElementById("admin-subscriber-list")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  };
  const toggle = (key: string) => applyFilter(filter === key ? "all" : key);
  const visible = useMemo(() => {
    const list = accounts.filter((row) => {
      let ok = true;
      if (filter.startsWith("tier:")) ok = row.propensityTier === filter.slice(5);
      else if (filter.startsWith("plan:")) ok = row.currentSubscriber && row.plan.toUpperCase() === filter.slice(5);
      else if (filter.startsWith("reason:")) ok = row.status === "canceled" && ((row.cancelLabel || "Motivo não informado") === filter.slice(7) || (filter.slice(7) === "Outros" && !stats.reasonSlices.slice(0, 5).some(([label]) => label === (row.cancelLabel || "Motivo não informado"))));
      else if (filter === "quota") ok = row.quotaHits30 > 0;
      else if (filter.startsWith("surface:")) ok = row.usageBySurface?.mainSurface === filter.slice(8);
      else if (filter !== "all") ok = row.status === filter;
      const text = `${row.name} ${row.email} ${(row.emails || []).map((e) => e.email).join(" ")} ${(row.probableLinks || []).map((e) => e.email).join(" ")} ${row.plan}`.toLowerCase();
      return ok && (!query || text.includes(query.toLowerCase()));
    });
    return isFree ? list.sort((a, b) => b.propensity - a.propensity || (a.daysSinceActivity ?? 9999) - (b.daysSinceActivity ?? 9999)) : list;
  }, [accounts, filter, query, isFree, stats.reasonSlices]);
  const selected = accounts.find((row) => row.id === selectedId) || null;

  const likely = accounts.filter((row) => row.propensityTier === "hot" || row.propensityTier === "warm").sort((a, b) => b.propensity - a.propensity).slice(0, 6);
  const limitHitters = [...stats.quota30].sort((a, b) => b.quotaHits30 - a.quotaHits30).slice(0, 6);
  const recentSubs = accounts.filter((row) => row.currentSubscriber).sort((a, b) => (Date.parse(b.subscribedAt || "") || 0) - (Date.parse(a.subscribedAt || "") || 0)).slice(0, 6);
  const recentCancels = accounts.filter((row) => row.status === "canceled").sort((a, b) => (Date.parse(b.canceledAt || "") || 0) - (Date.parse(a.canceledAt || "") || 0)).slice(0, 6);
  const filterLabel = filter === "all" ? null : filter.startsWith("tier:") ? `Probabilidade: ${TIER[filter.slice(5) as Tier]?.label}` : filter.startsWith("plan:") ? `Plano ${filter.slice(5)}` : filter.startsWith("reason:") ? `Motivo: ${filter.slice(7)}` : filter.startsWith("surface:") ? MAIN_SURFACE[filter.slice(8)]?.[0] : filter === "quota" ? "Bateram o limite (30 dias)" : STATUS[filter as Status]?.label;

  return <div className="space-y-5">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <p className="tx-kicker">OWNER · {isFree ? "CONVERSÃO" : "RETENÇÃO"}</p>
        <h1 className="mt-2 text-3xl font-black tracking-[-.03em]">{isFree ? "Comportamento de Uso" : "Comportamento do Assinante"}</h1>
        <p className="mt-1 max-w-2xl text-sm text-[var(--tx-muted)]">{isFree ? "Contas sem assinatura válida hoje: quem usa, quem bateu o limite e quem tem mais chance de assinar." : "Quem assina, como está usando, quem está em risco e por que as pessoas cancelaram."}</p>
      </div>
      <div className="flex gap-2">
        <button onClick={() => setShowGuide((v) => !v)} className="tx-btn tx-btn-secondary"><Info size={14}/> Como medimos</button>
        <button onClick={() => void load(true)} className="tx-btn tx-btn-secondary"><RefreshCw size={14} className={loading ? "animate-spin" : ""}/> Atualizar</button>
      </div>
    </header>

    <div className="rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface)] px-4 py-3 text-xs leading-5 text-[var(--tx-muted)]">
      <b className="text-[var(--tx-text)]">Dois indicadores:</b> Status (Ativo, Em risco ou Inativo) mede recência do uso. Temperatura (Quente, Morno ou Frio) combina recência, frequência e sinais de compra; uso recorrente agora aquece a conta mesmo sem clique em assinar. A coluna Último uso mostra data e hora exatas.
    </div>
    {error && <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-500"><span>{error}</span><button type="button" onClick={() => void load(true)} className="rounded-lg border border-red-500/40 px-3 py-1.5 text-xs font-bold">Tentar novamente</button></div>}
    {historyMeta?.productEventsTruncated && <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-700 dark:text-amber-300">O histórico de eventos é muito grande; esta consulta usou até 20 mil eventos recentes dos últimos 180 dias para manter o painel responsivo. Algumas contas podem ter eventos fora deste recorte.</div>}

    {showGuide && <section className="tx-surface rounded-2xl p-5">
      <h2 className="text-lg font-black">Como cada indicador é calculado</h2>
      <p className="mt-1 text-xs text-[var(--tx-muted)]">Uso = eventos de recursos (pesquisas, análises, IA, módulos). Login, pagamentos e telas de assinatura não contam como uso. O plano segue a mesma regra do site e da extensão: todos os e-mails da conta são consultados e o melhor plano com status válido (active, trialing, past_due) vence.</p>
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        {(Object.keys(STATUS) as Status[]).map((key) => { const s = STATUS[key]; return <div key={key} className="rounded-xl border border-[var(--tx-border)] p-4">
          <div className="flex items-center gap-2"><StatusPill status={key}/></div>
          <p className="mt-2 text-xs font-semibold">{s.meaning}</p>
          <p className="mt-1 text-[11px] leading-5 text-[var(--tx-muted)]"><b>Parâmetros:</b> {s.rule}</p>
        </div>; })}
      </div>
      {isFree && <div className="mt-4 rounded-xl border border-[var(--tx-border)] p-4">
        <h3 className="flex items-center gap-2 text-sm font-black"><Gauge size={15}/> Temperatura e sinais de conversão (0 a 100)</h3>
        <div className="mt-3 grid gap-x-6 gap-y-1.5 text-[11px] md:grid-cols-2">{SCORE_RULES.map(([rule, points]) => <div key={rule} className="flex justify-between gap-3 border-b border-[var(--tx-border)] py-1 last:border-0"><span className="text-[var(--tx-muted)]">{rule}</span><b className="whitespace-nowrap tabular-nums">{points}</b></div>)}</div>
        <div className="mt-3 grid gap-2 sm:grid-cols-3">{(Object.keys(TIER) as Tier[]).map((key) => <div key={key} className="flex items-start gap-2 text-[11px]"><span className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: TIER[key].color }}/><span><b>{TIER[key].label}:</b> <span className="text-[var(--tx-muted)]">{TIER[key].rule}</span></span></div>)}</div>
      </div>}
    </section>}

    {loading && !accounts.length ? <div className="tx-surface rounded-2xl p-10 text-center text-sm text-[var(--tx-muted)]">Carregando histórico de uso…</div> : error && !accounts.length ? null : <>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {isFree ? <>
          <Kpi title="Contas sem assinatura" value={n(accounts.length)} hint={`${n(stats.active)} ativas nos últimos 30 dias`} Icon={Users}/>
          <Kpi title="Prováveis assinantes" value={n(stats.tiers.hot + stats.tiers.warm)} hint={`${n(stats.tiers.hot)} quentes · ${n(stats.tiers.warm)} mornos`} Icon={Sparkles}/>
          <Kpi title="Bateram o limite" value={n(stats.quota30.length)} hint={`nos últimos 30 dias · ${n(stats.quotaEver.length)} desde o início`} Icon={Gauge}/>
          <Kpi title="Checkout abandonado" value={n(stats.checkoutAbandon)} hint="abriram o pagamento e não assinaram" Icon={CreditCard}/>
        </> : <>
          <Kpi title="Assinantes ativos" value={n(stats.current.length)} hint={historyMeta?.stripeReconcile?.stripeOk && historyMeta?.stripeReconcile?.stripeComplete ? `${n(historyMeta.stripeReconcile.countedFromStripe)} Stripe + ${n(historyMeta.stripeReconcile.countedManual)} manual · ${n(stats.newSubs30)} novos em 30 dias` : `${n(stats.newSubs30)} novos nos últimos 30 dias`} Icon={Users}/>
          <Kpi title="Saudáveis" value={pct(accounts.filter((r) => r.currentSubscriber && r.status === "active").length, stats.current.length)} hint="dos assinantes com uso regular" Icon={CheckCircle2}/>
          <Kpi title="Em risco ou inativos" value={n(accounts.filter((r) => r.currentSubscriber && (r.status === "at_risk" || r.status === "inactive")).length)} hint="assinantes pagando com pouco ou nenhum uso" Icon={AlertTriangle}/>
          <Kpi title="Cancelamentos" value={n(stats.canceled)} hint={`${n(stats.canceled30)} nos últimos 30 dias`} Icon={XCircle}/>
        </>}
      </div>

      {!isFree && <StripeReconcilePanel data={historyMeta?.stripeReconcile}/>}

      <div className="grid gap-3 lg:grid-cols-3">
        {isFree ? <>
          <Donut title="Temperatura das contas" subtitle="Combina uso recente/frequente com limites, checkouts e cliques em assinar. Não é uma previsão garantida de compra." slices={tierSlices} centerLabel="contas" onSelect={toggle} selected={filter}/>
          <Donut title="Engajamento das contas free" subtitle="Status calculado pela frequência e pela data do último uso." slices={statusSlices} centerLabel="contas" onSelect={toggle} selected={filter}/>
          <section className="tx-surface rounded-2xl p-5">
            <h3 className="text-sm font-black">Limites e intenção de compra</h3>
            <p className="mt-1 text-[11px] leading-5 text-[var(--tx-muted)]">Quanto da base free já esbarrou no plano. Clique para filtrar a lista.</p>
            <div className="mt-5 space-y-4">
              <button type="button" onClick={() => toggle("quota")} className={`block w-full rounded-lg p-1 text-left ${filter === "quota" ? "ring-1 ring-[var(--tx-accent)]" : ""}`}><Meter label="Bateram o limite (30 dias)" value={stats.quota30.length} total={accounts.length} color="#F2C94C"/></button>
              <Meter label="Bateram o limite alguma vez" value={stats.quotaEver.length} total={accounts.length} color="#F2C94C"/>
              <Meter label="Abriram o checkout" value={stats.checkoutAbandon} total={accounts.length} color="#F2C94C"/>
              <Meter label="Clicaram em assinar" value={accounts.filter((r) => r.upgradeClicks > 0).length} total={accounts.length} color="#F2C94C"/>
            </div>
          </section>
        </> : <>
          <Donut title="Saúde da base" subtitle="Todos que já assinaram, pelo status de uso e de assinatura." slices={statusSlices} centerLabel="contas" onSelect={toggle} selected={filter}/>
          <Donut title="Assinantes por plano" subtitle="Somente assinaturas válidas hoje (active, trialing ou past_due)." slices={planSlices} centerLabel="assinantes" onSelect={toggle} selected={filter}/>
          <Donut title="Por que cancelaram" subtitle="Motivo informado no Stripe ao cancelar. Clique para ver quem." slices={reasonSlices.length ? reasonSlices : [{ key: "none", label: "Sem cancelamentos", value: 0, color: "#64748B" }]} centerLabel="cancelamentos" onSelect={toggle} selected={filter}/>
        </>}
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        {isFree ? <>
          <section className="tx-surface rounded-2xl p-5">
            <h3 className="flex items-center gap-2 text-sm font-black"><Sparkles size={15}/> Contas mais aquecidas</h3>
            <p className="mt-1 text-[11px] text-[var(--tx-muted)]">Ordenado por uso recente/frequente e sinais de compra. A conta pode estar ativa mesmo sem ter clicado em assinar.</p>
            <div className="mt-3 space-y-2">{likely.length ? likely.map((row) => <button key={row.id} onClick={() => setSelectedId(row.id)} className="block w-full rounded-xl border border-[var(--tx-border)] p-3 text-left hover:bg-[var(--tx-surface-2)]">
              <div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate text-xs font-bold">{row.name}</span><TierPill tier={row.propensityTier} score={row.propensity}/></div>
              <div className="mt-2 flex flex-wrap gap-1.5">{row.propensityFactors.filter((f) => f.points > 0).map((f) => <span key={f.label} className="rounded-full bg-[var(--tx-surface-2)] px-2 py-0.5 text-[10px]">{f.label} <b>+{f.points}</b></span>)}</div>
            </button>) : <p className="rounded-xl bg-[var(--tx-surface-2)] p-4 text-xs text-[var(--tx-muted)]">Nenhuma conta com sinal forte de compra ainda.</p>}</div>
          </section>
          <section className="tx-surface rounded-2xl p-5">
            <h3 className="flex items-center gap-2 text-sm font-black"><Gauge size={15}/> Quem bateu o limite (30 dias)</h3>
            <p className="mt-1 text-[11px] text-[var(--tx-muted)]">Evento de limite diário atingido na extensão ou no site, com o recurso que travou.</p>
            <div className="mt-3 space-y-2">{limitHitters.length ? limitHitters.map((row) => <button key={row.id} onClick={() => setSelectedId(row.id)} className="block w-full rounded-xl border border-[var(--tx-border)] p-3 text-left hover:bg-[var(--tx-surface-2)]">
              <div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate text-xs font-bold">{row.name}</span><span className="text-xs tabular-nums"><b>{n(row.quotaHits30)}x</b> <span className="text-[var(--tx-muted)]">· último {fmtDay(row.lastQuotaAt)}</span></span></div>
              <p className="mt-1 truncate text-[10px] text-[var(--tx-muted)]">{row.quotaFeatures.map((f) => `${f.name} (${f.count})`).join(" · ") || "Recurso não informado"}</p>
            </button>) : <p className="rounded-xl bg-[var(--tx-surface-2)] p-4 text-xs text-[var(--tx-muted)]">Ninguém bateu o limite nos últimos 30 dias.</p>}</div>
          </section>
        </> : <>
          <section className="tx-surface rounded-2xl p-5">
            <h3 className="flex items-center gap-2 text-sm font-black"><TrendingUp size={15}/> Quem assinou e o que levou à assinatura</h3>
            <p className="mt-1 text-[11px] text-[var(--tx-muted)]">{n(stats.subsWithQuotaBefore)} de {n(accounts.filter((r) => r.isSubscriber).length)} assinantes bateram o limite antes de assinar. Abaixo, o que cada um mais usou antes da compra.</p>
            <div className="mt-3 space-y-2">{recentSubs.length ? recentSubs.map((row) => <button key={row.id} onClick={() => setSelectedId(row.id)} className="block w-full rounded-xl border border-[var(--tx-border)] p-3 text-left hover:bg-[var(--tx-surface-2)]">
              <div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate text-xs font-bold">{row.name} <span className="font-normal text-[var(--tx-muted)]">· {row.plan.toUpperCase()}</span></span><span className="text-[10px] text-[var(--tx-muted)]">{row.subscribedAt ? `assinou ${fmtDay(row.subscribedAt)}` : "data não registrada"}</span></div>
              <p className="mt-1 text-[10px] text-[var(--tx-muted)]">{row.subscribeDrivers.quotaHitsBefore > 0 ? `Bateu o limite ${row.subscribeDrivers.quotaHitsBefore}x antes · ` : ""}{row.subscribeDrivers.topModules.length ? `Mais usado antes: ${row.subscribeDrivers.topModules.map((m) => m.name).join(", ")}` : "Sem uso registrado antes da assinatura"}</p>
            </button>) : <p className="rounded-xl bg-[var(--tx-surface-2)] p-4 text-xs text-[var(--tx-muted)]">Nenhum assinante ativo identificado.</p>}</div>
          </section>
          <section className="tx-surface rounded-2xl p-5">
            <h3 className="flex items-center gap-2 text-sm font-black"><UserRoundX size={15}/> Cancelamentos recentes</h3>
            <p className="mt-1 text-[11px] text-[var(--tx-muted)]">Motivo e comentário enviados pelo Stripe, e como estava o uso antes de sair.</p>
            <div className="mt-3 space-y-2">{recentCancels.length ? recentCancels.map((row) => <button key={row.id} onClick={() => setSelectedId(row.id)} className="block w-full rounded-xl border border-[var(--tx-border)] p-3 text-left hover:bg-[var(--tx-surface-2)]">
              <div className="flex items-center justify-between gap-2"><span className="min-w-0 truncate text-xs font-bold">{row.name}</span><span className="text-[10px] text-[var(--tx-muted)]">{fmtDay(row.canceledAt)}</span></div>
              <p className="mt-1 text-[11px]"><b>{row.cancelLabel || "Motivo não informado"}</b>{row.cancelComment ? <span className="text-[var(--tx-muted)]"> · “{row.cancelComment}”</span> : null}</p>
              <p className="mt-1 text-[10px] text-[var(--tx-muted)]">{n(row.activeDays)} dias ativos no total · {row.lastActivityAt ? `último uso ${fmtDay(row.lastActivityAt)}` : "nunca usou recursos"}</p>
            </button>) : <p className="rounded-xl bg-[var(--tx-surface-2)] p-4 text-xs text-[var(--tx-muted)]">Nenhum cancelamento registrado.</p>}</div>
          </section>
        </>}
      </div>

      <section id="admin-subscriber-list" className="tx-surface scroll-mt-5 rounded-2xl p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-black">{isFree ? "Contas sem assinatura" : "Contas assinantes"}</h2>
            <p className="mt-1 text-xs text-[var(--tx-muted)]">{n(visible.length)} contas{filterLabel ? <> · filtro: <b>{filterLabel}</b> <button onClick={() => applyFilter("all")} className="ml-1 underline">limpar</button></> : null}. Clique em uma linha para ver o detalhe.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {!isFree && <select aria-label="Filtrar por plano" value={filter.startsWith("plan:") ? filter.slice(5) : "all"} onChange={(event) => applyFilter(event.target.value === "all" ? "all" : `plan:${event.target.value}`)} className="rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface)] px-3 py-2 text-xs">
              <option value="all">Todos os planos</option>{[...stats.planCounts.keys()].sort().map((plan) => <option key={plan} value={plan}>{plan}</option>)}
            </select>}
            <select aria-label="Filtrar por origem de uso" value={filter.startsWith("surface:") ? filter : "all"} onChange={(event) => applyFilter(event.target.value)} className="rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface)] px-3 py-2 text-xs">
              <option value="all">Site e extensão</option><option value="surface:site">Usa pelo site</option><option value="surface:extension">Usa pela extensão</option><option value="surface:both">Usa os dois</option><option value="surface:none">Sem uso</option>
            </select>
            <select aria-label="Filtrar por status" value={filter.includes(":") || filter === "quota" ? "all" : filter} onChange={(event) => applyFilter(event.target.value)} className="rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface)] px-3 py-2 text-xs">
              <option value="all">Todos os status</option>{(Object.keys(STATUS) as Status[]).map((key) => <option key={key} value={key}>{key === "canceled" && isFree ? "Ex-assinante" : STATUS[key].label}</option>)}
            </select>
            <label className="relative"><Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--tx-muted)]"/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Buscar nome ou e-mail" className="w-full rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface)] py-2 pl-9 pr-3 text-xs sm:w-60"/></label>
          </div>
        </div>
        {visible.length ? <div className="overflow-auto rounded-xl border border-[var(--tx-border)]"><table className="w-full min-w-[1080px] text-left text-xs">
          <thead className="bg-[var(--tx-surface-2)] text-[var(--tx-muted)]"><tr>{[isFree ? "Usuário" : "Assinante", "Status e motivo", isFree ? "Temperatura" : "Plano", "Limite (30d)", "Último uso", "Uso em 30 dias", isFree ? "Intenção" : "Assinatura"].map((label) => <th key={label} className="px-3 py-3 font-bold">{label}</th>)}</tr></thead>
          <tbody>{visible.map((row) => <tr key={row.id} onClick={() => setSelectedId(selectedId === row.id ? null : row.id)} className={`cursor-pointer border-t border-[var(--tx-border)] align-top hover:bg-[var(--tx-surface-2)] ${selectedId === row.id ? "bg-[var(--tx-surface-2)]" : ""}`}>
            <td className="px-3 py-3"><div className="font-bold">{row.name}</div><EmailList row={row}/></td>
            <td className="px-3 py-3"><StatusPill status={row.status}/><SignalTags row={row}/><div className="mt-1.5 max-w-[220px] text-[10px] leading-4 text-[var(--tx-muted)]">{row.statusReasons.join(" · ")}</div></td>
            <td className="px-3 py-3">{isFree ? <TierPill tier={row.propensityTier} score={row.propensity}/> : <><b>{row.isOwner ? "OWNER" : row.plan.toUpperCase()}</b><div className="mt-1 text-[10px] text-[var(--tx-muted)]">{row.isOwner ? "Conta administrativa" : row.billingStatus}</div></>}</td>
            <td className="px-3 py-3 tabular-nums">{row.quotaHits30 ? <b>{n(row.quotaHits30)}x</b> : <span className="text-[var(--tx-muted)]">—</span>}{row.quotaHits > row.quotaHits30 ? <div className="mt-1 text-[10px] text-[var(--tx-muted)]">{n(row.quotaHits)}x no total</div> : null}</td>
            <td className="whitespace-nowrap px-3 py-3"><span className={row.lastActivityAt ? "font-semibold" : "text-[var(--tx-muted)]"}>{elapsed(row.hoursSinceActivity, row.daysSinceActivity)}</span><div className="mt-1 text-[10px] font-medium text-[var(--tx-muted)]">{row.lastActivityAt ? fmt(row.lastActivityAt) : "Data/hora não registrada"}</div><div className="mt-1 text-[10px] text-[var(--tx-muted)]">{row.lastResource || "—"}</div></td>
            <td className="px-3 py-3"><b className="tabular-nums">{n(row.activeDays30)} dias</b><div className="mt-1 text-[10px] text-[var(--tx-muted)]">{n(row.actions30)} ações · {n(row.searchCount)} pesquisas no total</div><SurfaceMini row={row}/></td>
            <td className="px-3 py-3 text-[10px]">{isFree ? <span className="text-[var(--tx-muted)]">{n(row.upgradeClicks)} cliques em assinar · {n(row.checkoutStarts)} checkouts</span> : row.status === "canceled" ? <span><b>{row.cancelLabel || "Motivo não informado"}</b><div className="text-[var(--tx-muted)]">cancelou {fmtDay(row.canceledAt)}</div></span> : <span className="text-[var(--tx-muted)]">{row.subscribedAt ? <>desde <b className="text-[var(--tx-text)]">{fmtDay(row.subscribedAt)}</b></> : "data não registrada"}{row.paymentFailures ? ` · ${row.paymentFailures} falha(s) de pagamento` : ""}{row.cancelScheduled && <span className="mt-1 block font-bold text-orange-500">Cancelamento agendado{row.accessUntil ? ` · acesso até ${fmtDay(row.accessUntil)}` : ""}</span>}</span>}</td>
          </tr>)}</tbody>
        </table></div> : <p className="rounded-xl bg-[var(--tx-surface-2)] p-5 text-sm text-[var(--tx-muted)]">{accounts.length ? "Nenhuma conta corresponde aos filtros." : isFree ? "Ainda não há contas sem assinatura identificadas." : "Ainda não há contas assinantes identificadas."}</p>}
      </section>
    </>}

    {selected && <section id="admin-subscriber-detail" className="tx-surface scroll-mt-5 rounded-2xl p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><p className="tx-kicker">DETALHE DA CONTA</p><h2 className="mt-2 text-xl font-black">{selected.name}</h2><p className="text-sm text-[var(--tx-muted)]">{selected.email} · {selected.plan.toUpperCase()} · cobrança {selected.billingStatus}</p><EmailList row={selected} full/></div>
        <div className="flex flex-wrap gap-2 text-xs"><StatusPill status={selected.status}/><span className="rounded-full bg-[var(--tx-surface-2)] px-3 py-1"><Users className="mr-1 inline" size={13}/>{n(selected.loginCount)} logins</span><span className="rounded-full bg-[var(--tx-surface-2)] px-3 py-1"><Activity className="mr-1 inline" size={13}/>{n(selected.activeDays)} dias ativos</span><button onClick={() => setSelectedId(null)} className="rounded-full border border-[var(--tx-border)] px-3 py-1">Fechar</button></div>
      </div>
      <div className="mt-4 grid gap-3 md:grid-cols-2">
        <div className="rounded-xl border border-[var(--tx-border)] p-4"><p className="text-xs font-black">Por que está “{STATUS[selected.status].label}”</p><ul className="mt-2 list-disc space-y-1 pl-4 text-[11px] text-[var(--tx-muted)]">{selected.statusReasons.map((r) => <li key={r}>{r}</li>)}</ul><p className="mt-2 text-[10px] text-[var(--tx-muted)]">Regra: {STATUS[selected.status].rule}</p></div>
        {!selected.currentSubscriber ? <div className="rounded-xl border border-[var(--tx-border)] p-4"><p className="flex items-center justify-between text-xs font-black"><span>Temperatura da conta</span><TierPill tier={selected.propensityTier} score={selected.propensity}/></p><ul className="mt-2 space-y-1 text-[11px]">{selected.propensityFactors.length ? selected.propensityFactors.map((f) => <li key={f.label} className="flex justify-between gap-2"><span className="text-[var(--tx-muted)]">{f.label}</span><b className="tabular-nums">{f.points > 0 ? `+${f.points}` : f.points}</b></li>) : <li className="text-[var(--tx-muted)]">Nenhum sinal de atividade ou compra registrado.</li>}</ul></div>
          : <div className="rounded-xl border border-[var(--tx-border)] p-4"><p className="text-xs font-black">Uso antes da assinatura</p><p className="mt-2 text-[11px] text-[var(--tx-muted)]">{selected.subscribeDrivers.actionsBefore ?? 0} ações em {selected.subscribeDrivers.activeDaysBefore ?? 0} dias ativos{selected.subscribeDrivers.firstUseAt ? ` · de ${fmtDay(selected.subscribeDrivers.firstUseAt)} a ${fmtDay(selected.subscribeDrivers.lastUseAt || null)}` : " · sem uso anterior registrado"}{selected.subscribeDrivers.daysFromSignupToSubscribe !== null && selected.subscribeDrivers.daysFromSignupToSubscribe !== undefined ? ` · assinou ${selected.subscribeDrivers.daysFromSignupToSubscribe} dias após o cadastro` : ""}. {selected.subscribeDrivers.quotaHitsBefore > 0 ? `Atingiu limites ${selected.subscribeDrivers.quotaHitsBefore}x. ` : ""}{selected.subscribeDrivers.topModules.length ? `Mais usados: ${selected.subscribeDrivers.topModules.map((m) => `${m.name} (${m.count})`).join(", ")}.` : ""}</p></div>}
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-5">{[["Cadastro", selected.createdAt], ["Contratação", selected.subscribedAt], ["Último login", selected.lastLoginAt], ["Última ação real", selected.lastActionAt ?? selected.lastActivityAt], [selected.extension?.state === "uninstalled" ? "Desinstalou a extensão" : "Sinal automático da extensão", selected.extension?.state === "uninstalled" ? selected.extension.uninstalledAt : selected.extension?.lastSeen ?? null]].map(([title, value]) => <div key={title} className="rounded-xl bg-[var(--tx-surface-2)] p-3"><p className="text-[10px] font-bold text-[var(--tx-muted)]">{title}</p><p className="mt-1 text-xs font-semibold">{fmt(value as string | null)}</p></div>)}</div>
      {selected.cancelScheduled && <p className="mt-3 rounded-xl bg-orange-500/10 p-3 text-xs"><b>Cancelamento agendado:</b> continua com acesso{selected.accessUntil ? ` até ${fmt(selected.accessUntil)}` : " até o fim do período pago"}.{selected.usageSignal === "action" ? " Segue usando de verdade nos últimos 7 dias." : selected.extension?.state === "uninstalled" ? " Já desinstalou a extensão." : selected.usageSignal === "sync_only" ? " A extensão está instalada, mas sem uso real nos últimos 7 dias." : " Sem uso real nos últimos 7 dias."}</p>}
      {(selected.canceledAt || selected.cancellationRequestedAt) && <p className="mt-3 rounded-xl bg-rose-500/10 p-3 text-xs"><b>{selected.canceledAt ? "Cancelamento concluído:" : "Cancelamento solicitado:"}</b> {fmt(selected.canceledAt || selected.cancellationRequestedAt || null)}{selected.cancellationRequestedAt && selected.canceledAt ? ` · solicitação em ${fmt(selected.cancellationRequestedAt)}` : ""} · {selected.cancelLabel || "Motivo não informado"}{selected.cancelComment ? ` · “${selected.cancelComment}”` : ""}{selected.cancellationStatus && !selected.canceledAt ? ` · status ${selected.cancellationStatus}` : ""}</p>}
      {selected.quotaFeatures.length > 0 && <p className="mt-3 rounded-xl bg-[var(--tx-surface-2)] p-3 text-xs"><b>Limites atingidos:</b> {selected.quotaFeatures.map((f) => `${f.name} (${f.count}x)`).join(" · ")} · último em {fmt(selected.lastQuotaAt)}</p>}
      <h3 className="mb-3 mt-6 text-sm font-black">Jornada de assinatura e pagamentos</h3>
      <div className="mb-3 grid gap-2 sm:grid-cols-4">{[["Limites atingidos", selected.quotaHits], ["Cliques para assinar", selected.upgradeClicks], ["Checkouts iniciados", selected.checkoutStarts], ["Falhas de pagamento", selected.paymentFailures]].map(([title, value]) => <div key={title} className="rounded-xl bg-[var(--tx-surface-2)] p-3"><p className="text-[10px] font-bold text-[var(--tx-muted)]">{title}</p><p className="mt-1 text-xl font-black tabular-nums">{n(value as number)}</p></div>)}</div>
      {selected.paymentJourney.length ? <div className="max-h-[320px] space-y-2 overflow-auto">{selected.paymentJourney.map((event, index) => <div key={`${event.eventName}:${event.at}:${index}`} className="rounded-xl border border-[var(--tx-border)] p-3"><p className="text-xs font-bold">{event.label}{event.plan ? ` · ${event.plan}` : ""}</p><p className="mt-1 text-[10px] text-[var(--tx-muted)]">{fmt(event.at)}{event.source ? ` · ${event.source}` : ""}</p></div>)}</div> : <p className="text-xs text-[var(--tx-muted)]">Nenhum evento de plano, limite ou checkout registrado para esta conta.</p>}
      <SurfaceDetail row={selected}/>
      <h3 className="mb-3 mt-5 text-sm font-black">Recursos usados · por módulo e origem</h3>{selected.modules.length ? <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">{selected.modules.map((module) => <div key={module.key} className="flex items-center justify-between gap-3 rounded-xl border border-[var(--tx-border)] p-3"><span className="text-xs font-semibold">{module.name}<span className="mt-1 block text-[10px] font-normal text-[var(--tx-muted)]"><Clock3 className="mr-1 inline" size={11}/>Último uso {fmt(module.lastUsedAt)}</span><span className="mt-1 block text-[10px] font-normal text-[var(--tx-muted)]">Site {n(module.siteCount)}x · Extensão {n(module.extensionCount)}x{module.unknownSourceCount ? ` · Origem desconhecida ${n(module.unknownSourceCount)}x` : ""}</span></span><span className="rounded-full bg-[var(--tx-surface-2)] px-2.5 py-1 text-xs font-black tabular-nums">{n(module.count)}x</span></div>)}</div> : <p className="text-xs text-[var(--tx-muted)]">Nenhum recurso foi associado a esta conta.</p>}
      <h3 className="mb-3 mt-6 text-sm font-black">Atividade por sessão</h3>{selected.sessions.length ? <div className="max-h-[360px] space-y-2 overflow-auto">{selected.sessions.map((session) => <div key={session.id} className="rounded-xl border border-[var(--tx-border)] p-3"><div className="flex flex-wrap items-center justify-between gap-2"><div className="text-xs font-bold">Sessão<span className="ml-2 font-normal text-[var(--tx-muted)]">{fmt(session.startedAt)} até {fmt(session.lastActivityAt)}</span></div><span className="rounded-full bg-[var(--tx-surface-2)] px-2.5 py-1 text-[10px] font-bold">{n(session.actions)} ações</span></div><div className="mt-2 flex flex-wrap gap-1.5">{session.modules.map((module) => <span key={module.name} className="rounded-full bg-[var(--tx-surface-2)] px-2.5 py-1 text-[10px]">{module.name} · {n(module.count)}x</span>)}</div></div>)}</div> : <p className="text-xs text-[var(--tx-muted)]">Sem dias com uso registrado.</p>}
      <h3 className="mb-3 mt-6 text-sm font-black">Registro detalhado · data, horário e origem</h3>{selected.usageTimeline.length ? <div className="max-h-[440px] overflow-auto rounded-xl border border-[var(--tx-border)]"><div className="grid grid-cols-[minmax(130px,180px)_minmax(120px,1fr)_minmax(100px,150px)_minmax(120px,1fr)] gap-3 border-b border-[var(--tx-border)] bg-[var(--tx-surface-2)] px-3 py-2 text-[10px] font-black uppercase tracking-wide text-[var(--tx-muted)]"><span>Data e hora</span><span>Módulo</span><span>Origem</span><span>Evento</span></div>{selected.usageTimeline.map((event, index) => <div key={`${event.at}:${event.eventName}:${index}`} className="grid grid-cols-[minmax(130px,180px)_minmax(120px,1fr)_minmax(100px,150px)_minmax(120px,1fr)] gap-3 border-b border-[var(--tx-border)] px-3 py-2.5 text-[11px] last:border-0"><span className="text-[var(--tx-muted)]">{fmt(event.at)}</span><b>{event.module}</b><span>{event.surface}</span><span>{event.label}</span></div>)}</div> : <p className="text-xs text-[var(--tx-muted)]">Nenhum evento detalhado foi gravado para esta conta. A lista começa a preencher conforme a telemetria registra o uso.</p>}
    </section>}
  </div>;
}


// [conferência Stripe 2026-12-09] Mostra quem o cadastro dá como pago sem assinatura viva no Stripe.
const ISSUE_LABEL: Record<string, { label: string; tone: string }> = {
  canceled_keeps_access: { label: "Cancelou e manteve o plano", tone: "text-red-600 dark:text-red-300" },
  duplicate: { label: "Duplicado", tone: "text-amber-700 dark:text-amber-300" },
  stripe_not_found: { label: "Não existe no Stripe", tone: "text-amber-700 dark:text-amber-300" },
  multiple_live: { label: "2+ assinaturas vivas", tone: "text-amber-700 dark:text-amber-300" },
  stripe_live_site_free: { label: "Paga, mas está Free", tone: "text-amber-700 dark:text-amber-300" },
  manual: { label: "Manual", tone: "text-[var(--tx-muted)]" },
};
function StripeReconcilePanel({ data }: { data: any }) {
  const [open, setOpen] = useState(false);
  if (!data) return null;
  if (!data.stripeOk || !data.stripeComplete) return <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-700 dark:text-amber-300">Não foi possível ler todas as assinaturas do Stripe agora. A contagem de assinantes está usando só o cadastro e pode incluir cancelados. Clique em Atualizar em alguns minutos.</div>;
  const risky = (data.issues || []).filter((x: any) => x.issue !== "manual");
  const byStatus = Object.entries(data.stripeLiveByStatus || {}).map(([k, v]) => `${v} ${k}`).join(" · ") || "0";
  return <section className={`tx-surface rounded-2xl p-5 ${risky.length ? "ring-1 ring-red-500/40" : ""}`}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h3 className="text-sm font-black">Conferência com o Stripe</h3>
        <p className="mt-1 text-[11px] leading-5 text-[var(--tx-muted)]">Stripe: {n(data.stripeLiveTotal)} assinaturas vivas ({byStatus}). Painel: {n(data.countedAccounts)} assinantes = {n(data.countedFromStripe)} pelo Stripe + {n(data.countedManual)} manual.{data.orphanLive?.length ? ` ${n(data.orphanLive.length)} assinatura(s) do Stripe sem conta no site.` : ""}</p>
      </div>
      <button type="button" onClick={() => setOpen((v) => !v)} className={`rounded-lg px-3 py-1.5 text-xs font-black ${risky.length ? "bg-red-500/15 text-red-600 dark:text-red-300" : "bg-[var(--tx-surface-2)]"}`}>{risky.length ? `${n(risky.length)} divergência(s)` : "Tudo confere"} · {open ? "ocultar" : "ver"}</button>
    </div>
    {open && <div className="mt-3 overflow-x-auto"><table className="w-full min-w-[640px] text-left text-[11px]">
      <thead className="text-[var(--tx-muted)]"><tr><th className="py-1 pr-2">Tipo</th><th className="pr-2">Conta</th><th className="pr-2">Cadastro</th><th className="pr-2">Stripe</th></tr></thead>
      <tbody>{(data.issues || []).map((x: any, i: number) => <tr key={`${x.key}-${x.issue}-${i}`} className="border-t border-[var(--tx-border)] align-top">
        <td className={`py-1.5 pr-2 font-black ${ISSUE_LABEL[x.issue]?.tone || ""}`} title={x.detail}>{ISSUE_LABEL[x.issue]?.label || x.issue}</td>
        <td className="pr-2"><b>{x.name || "—"}</b><br/><span className="text-[var(--tx-muted)]">{x.email}</span></td>
        <td className="pr-2">{String(x.rowPlan).toUpperCase()} · {x.rowStatus}</td>
        <td className="break-all pr-2 text-[var(--tx-muted)]">{x.stripe}</td>
      </tr>)}
      {(data.orphanLive || []).map((x: any) => <tr key={x.id} className="border-t border-[var(--tx-border)] align-top">
        <td className="py-1.5 pr-2 font-black text-[var(--tx-muted)]">Stripe sem conta</td><td className="pr-2">{x.email || "—"}</td><td className="pr-2">—</td><td className="break-all pr-2 text-[var(--tx-muted)]">{x.id} {x.status}</td>
      </tr>)}</tbody>
    </table>{!data.issues?.length && !data.orphanLive?.length && <p className="mt-2 text-xs text-[var(--tx-muted)]">Nenhuma divergência.</p>}</div>}
  </section>;
}
