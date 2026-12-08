"use client";
import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import { MessageSquare, RefreshCw, Star } from "lucide-react";

// Painel Owner: feedback da extensão (nota 1-5) e pesquisa de desinstalação.
type Row = { id: string; created_at: string; kind: "uninstall" | "rating"; rating: number | null; reasons: string[] | null; comment: string | null; email: string | null; email_verified: boolean; plan: string | null; version: string | null; install_id: string | null; page: string | null };
type Payload = { rows: Row[]; days?: number; reasons?: Record<string, string>; error?: string };

export default function AdminFeedback() {
  const [data, setData] = useState<Payload | null>(null);
  const [days, setDays] = useState(30);
  const [kind, setKind] = useState<"all" | "rating" | "uninstall">("all");
  const [plan, setPlan] = useState("all");
  const [version, setVersion] = useState("all");
  const [loading, setLoading] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) return;
      const r = await fetch(`/api/extension/feedback?days=${days}`, { headers: { Authorization: `Bearer ${session.access_token}` }, cache: "no-store" });
      setData(await r.json().catch(() => ({ rows: [], error: "Resposta inválida" })));
    } catch (e: any) {
      setData({ rows: [], error: e?.message || "Falha ao carregar" });
    } finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, [days]);

  const rows = useMemo(() => (data?.rows || []).filter(r => (kind === "all" || r.kind === kind) && (plan === "all" || (r.plan || "—") === plan) && (version === "all" || (r.version || "—") === version)), [data, kind, plan, version]);
  const ratings = rows.filter(r => r.kind === "rating" && r.rating);
  const avg = ratings.length ? ratings.reduce((t, r) => t + Number(r.rating), 0) / ratings.length : null;
  const uninstalls = rows.filter(r => r.kind === "uninstall");
  const reasonCount = useMemo(() => {
    const m = new Map<string, number>();
    uninstalls.forEach(r => (r.reasons || []).forEach(x => m.set(x, (m.get(x) || 0) + 1)));
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [uninstalls]);
  const plans = useMemo(() => [...new Set((data?.rows || []).map(r => r.plan || "—"))].sort(), [data]);
  const versions = useMemo(() => [...new Set((data?.rows || []).map(r => r.version || "—"))].sort().reverse(), [data]);
  const dist = [5, 4, 3, 2, 1].map(n => ({ n, c: ratings.filter(r => Number(r.rating) === n).length }));
  const maxDist = Math.max(1, ...dist.map(d => d.c));
  const promoters = ratings.filter(r => Number(r.rating) >= 4).length;
  const label = (id: string) => data?.reasons?.[id] || id;
  const fmt = (iso: string) => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

  return <div className="space-y-4">
    <section className="tx-surface rounded-2xl p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><p className="tx-kicker">VOZ DO USUÁRIO</p><h1 className="mt-2 text-2xl font-black">Feedback</h1><p className="mt-1 text-xs text-[var(--tx-muted)]">Notas enviadas pelo botão “Enviar feedback” da extensão e do site, e respostas da pesquisa de desinstalação.</p></div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select value={days} onChange={e => setDays(Number(e.target.value))} className="rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"><option value={7}>7 dias</option><option value={30}>30 dias</option><option value={90}>90 dias</option><option value={365}>1 ano</option></select>
          <select value={kind} onChange={e => setKind(e.target.value as any)} className="rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"><option value="all">Tudo</option><option value="rating">Notas</option><option value="uninstall">Desinstalações</option></select>
          <select value={plan} onChange={e => setPlan(e.target.value)} className="rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"><option value="all">Todos os planos</option>{plans.map(p => <option key={p} value={p}>{p}</option>)}</select>
          <select value={version} onChange={e => setVersion(e.target.value)} className="rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"><option value="all">Todas as versões</option>{versions.map(v => <option key={v} value={v}>{v}</option>)}</select>
          <button type="button" onClick={() => void load()} className="tx-btn tx-btn-secondary"><RefreshCw size={14} className={loading ? "animate-spin" : ""} /> Atualizar</button>
        </div>
      </div>
      {data?.error && <p className="mt-3 rounded-xl bg-[var(--tx-surface-2)] p-3 text-xs">{data.error === "table_missing" ? "A tabela tubex_feedback ainda não existe. Rode o SQL supabase/tubex-feedback-20261208.sql no Supabase." : data.error}</p>}
      <div className="mt-4 grid gap-3 sm:grid-cols-3">
        <div className="rounded-xl bg-[var(--tx-surface-2)] p-3"><p className="text-[11px] text-[var(--tx-muted)]">Nota média</p><p className="mt-1 flex items-center gap-1 text-2xl font-black"><Star size={18} className="text-[var(--tx-accent)]" />{avg ? avg.toFixed(1) : "—"}<span className="text-xs font-normal text-[var(--tx-muted)]">({ratings.length} notas)</span></p></div>
        <div className="rounded-xl bg-[var(--tx-surface-2)] p-3"><p className="text-[11px] text-[var(--tx-muted)]">Respostas de desinstalação</p><p className="mt-1 text-2xl font-black">{uninstalls.length}</p></div>
        <div className="rounded-xl bg-[var(--tx-surface-2)] p-3"><p className="text-[11px] text-[var(--tx-muted)]">Motivo mais citado</p><p className="mt-1 text-sm font-bold">{reasonCount[0] ? `${label(reasonCount[0][0])} (${reasonCount[0][1]})` : "—"}</p></div>
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <div className="rounded-xl bg-[var(--tx-surface-2)] p-3"><p className="text-[11px] font-bold text-[var(--tx-muted)]">Distribuição das notas {ratings.length ? `· ${Math.round(promoters / ratings.length * 100)}% deram 4 ou 5` : ""}</p>
          <div className="mt-2 space-y-1.5">{dist.map(d => <div key={d.n} className="flex items-center gap-2 text-xs"><span className="w-8 shrink-0">{d.n}★</span><div className="h-3 flex-1 overflow-hidden rounded-full bg-[var(--tx-border)]"><div className="h-full rounded-full bg-[var(--tx-accent)]" style={{ width: `${d.c / maxDist * 100}%` }} /></div><span className="w-8 shrink-0 text-right font-bold">{d.c}</span></div>)}</div></div>
        <div className="rounded-xl bg-[var(--tx-surface-2)] p-3"><p className="text-[11px] font-bold text-[var(--tx-muted)]">Motivos de desinstalação</p>
          <div className="mt-2 space-y-1.5">{reasonCount.length ? reasonCount.map(([id, n]) => <div key={id} className="flex items-center gap-2 text-xs"><span className="w-44 shrink-0 truncate" title={label(id)}>{label(id)}</span><div className="h-3 flex-1 overflow-hidden rounded-full bg-[var(--tx-border)]"><div className="h-full rounded-full bg-[var(--tx-accent)]" style={{ width: `${n / Math.max(1, reasonCount[0][1]) * 100}%` }} /></div><span className="w-8 shrink-0 text-right font-bold">{n}</span></div>) : <p className="text-xs text-[var(--tx-muted)]">Sem respostas no período.</p>}</div></div>
      </div>
      {false && reasonCount.length > 0 && <div className="mt-3 flex flex-wrap gap-2 text-[11px]">{reasonCount.map(([id, n]) => <span key={id} className="rounded-full border border-[var(--tx-border)] px-2 py-1">{label(id)} · <b>{n}</b></span>)}</div>}
    </section>
    <section className="tx-surface rounded-2xl p-5">
      <h2 className="flex items-center gap-2 text-lg font-black"><MessageSquare size={18} /> Respostas ({rows.length})</h2>
      <div className="mt-3 max-h-[640px] overflow-auto">
        {rows.length ? <table className="w-full text-left text-xs"><thead><tr className="text-[var(--tx-muted)]"><th className="py-2 pr-2">Data</th><th className="pr-2">Tipo</th><th className="pr-2">Nota / motivos</th><th className="pr-2">Comentário</th><th className="pr-2">E-mail</th><th className="pr-2">Plano</th><th>Versão</th></tr></thead><tbody>
          {rows.map(r => <tr key={r.id} className="border-t border-[var(--tx-border)] align-top">
            <td className="whitespace-nowrap py-2 pr-2">{fmt(r.created_at)}</td>
            <td className="pr-2">{r.kind === "rating" ? (r.version === "site" ? "Nota (site)" : "Nota (extensão)") : "Desinstalou"}</td>
            <td className="pr-2">{r.kind === "rating" ? "★".repeat(Number(r.rating || 0)) + "☆".repeat(5 - Number(r.rating || 0)) : (r.reasons || []).map(label).join(", ") || "—"}</td>
            <td className="max-w-[360px] whitespace-pre-wrap break-words pr-2">{r.comment || "—"}</td>
            <td className="pr-2">{r.email ? <>{r.email}{!r.email_verified && <span className="text-[var(--tx-muted)]" title="E-mail informado, não verificado"> *</span>}</> : "—"}</td>
            <td className="pr-2">{r.plan || "—"}</td>
            <td>{r.version || "—"}</td>
          </tr>)}
        </tbody></table> : <p className="py-4 text-xs text-[var(--tx-muted)]">{loading ? "Carregando…" : "Nenhuma resposta no período."}</p>}
      </div>
      <p className="mt-2 text-[10px] text-[var(--tx-muted)]">* e-mail digitado pela pessoa (não verificado pelo Google).</p>
    </section>
  </div>;
}
