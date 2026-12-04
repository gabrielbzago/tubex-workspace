"use client";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Activity, Bot, CalendarClock, Puzzle, CircleSlash, Globe, Loader2, MousePointerClick, PlugZap, RefreshCw, Search, Sparkles, X } from "lucide-react";
import { authedFetch } from "@/lib/tubex-session";
import "./tubex-user-search.css";

type Kind = "owner" | "subscriber" | "former" | "free";
type Hit = { key: string; email: string | null; id: string | null; name: string; avatar: string | null; kind: Kind; plan: string; site: boolean; extension: boolean; lastSeen: string | null; createdAt: string | null };
type Signal = "action" | "open" | "login" | "sync_only" | "none";
type ExtState = "none" | "active" | "silent" | "uninstalled";
type TimelineItem = { at: string; event: string; label: string; module: string | null; surface: "site" | "extension" | "unknown"; detail: string | null; kind: "action" | "open" | "system"; email?: string | null };
type LinkedAccount = { email: string; via: string; lastActivityAt: string | null; lastActionAt: string | null; actions30: number; loginAt: string | null; extension: "none" | "active" | "silent"; used: boolean };
type Detail = {
  profile: {
    name: string; email: string; emails: string[]; avatar: string | null; ids: string[]; kind: Kind; plan: string; billingStatus: string | null;
    subscribedAt: string | null; createdAt: string | null; siteAccount: boolean; loginProvider: string | null; daysSinceActivity: number | null;
    subscription: null | { status: string; startedAt: string | null; periodEnd: string | null; cancelScheduled: boolean; accessUntil: string | null; canceledAt: string | null; endedAt: string | null; amount: number | null; interval: string | null };
  };
  last: { activityAt: string | null; actionAt: string | null; openAt: string | null; loginAt: string | null; extensionAt: string | null; aiAt: string | null };
  usageSignal: Signal;
  sitePlan?: { plan: string; email: string | null; ok: boolean; emails: { email: string; plan: string; status: string | null; source: string }[] } | null;
  accounts?: LinkedAccount[];
  extensionStatus: { state: ExtState; lastSeen: string | null; silentDays: number | null; uninstalledAt: string | null };
  summary: { events: number; actions: number; actions30: number; realActions30: number; actions7: number; activeDays30: number; sessions30: number; firstEventAt: string | null; site: number; extension: number; quotaHits: number; lastQuotaAt: string | null; upgradeClicks: number; checkouts: number; aiRequests: number; aiOk: number; aiFailed: number; aiCreditsMonth: number; truncated: boolean; eventsError?: string | null };
  daily: { day: string; count: number }[];
  modules: { key: string; name: string; count: number; count30: number; lastAt: string; site: number; extension: number }[];
  extension: { email: string | null; version: string | null; firstSeen: string | null; lastSeen: string | null; linked: boolean }[];
  timeline: TimelineItem[];
  ai: { at: string; kind: string; ok: boolean; code: string | null; credits: number }[];
  billing: { cancellations: { at: string; completedAt: string | null; reason: string | null; feedback: string | null; status: string | null }[]; sales: { plan: string | null; status: string | null; at: string | null }[] };
};

const TZ = "America/Sao_Paulo";
const fmt = (v: string | null | undefined) => v ? new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: TZ }).format(new Date(v)) : "—";
const fmtDay = (v: string | null | undefined) => v ? new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeZone: TZ }).format(new Date(v)) : "—";
const fmtTime = (v: string) => new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: TZ }).format(new Date(v));
const fmtLongDay = (v: string) => new Intl.DateTimeFormat("pt-BR", { weekday: "short", day: "2-digit", month: "short", timeZone: TZ }).format(new Date(v));
const n = (v: number) => new Intl.NumberFormat("pt-BR").format(v);
function ago(v: string | null | undefined) {
  if (!v) return "nunca";
  const diff = Date.now() - Date.parse(v);
  const h = Math.floor(diff / 3_600_000);
  if (h < 1) return "agora há pouco";
  if (h < 24) return `há ${h} h`;
  const d = Math.floor(h / 24);
  return d === 1 ? "ontem" : `há ${d} dias`;
}
const KIND: Record<Kind, { label: string; cls: string }> = {
  owner: { label: "Owner", cls: "is-owner" },
  subscriber: { label: "Assinante", cls: "is-sub" },
  former: { label: "Ex-assinante", cls: "is-former" },
  free: { label: "Free", cls: "is-free" },
};
const SIGNAL: Record<Signal, { title: string; text: string; tone: string }> = {
  action: { title: "Usando de verdade", text: "Fez ações reais (pesquisa, análise, IA ou cliques) nos últimos 7 dias.", tone: "good" },
  open: { title: "Só abriu, sem ação", text: "Abriu módulos ou a extensão nos últimos 7 dias, mas não usou um recurso.", tone: "warn" },
  login: { title: "Entrou, sem uso", text: "Fez login nos últimos 7 dias, sem ação registrada depois disso.", tone: "warn" },
  sync_only: { title: "Só a extensão ligada", text: "A extensão está instalada e sincroniza sozinha com o Chrome aberto, mas a pessoa não usou nada nos últimos 7 dias.", tone: "risk" },
  none: { title: "Sem uso recente", text: "Nenhuma ação, login ou sinal da extensão nos últimos 7 dias.", tone: "bad" },
};
const EXT: Record<ExtState, { label: string; tone: string }> = {
  none: { label: "Nunca instalou a extensão", tone: "muted" },
  active: { label: "Instalada e dando sinal", tone: "good" },
  silent: { label: "Sem sinal (provável desinstalação)", tone: "risk" },
  uninstalled: { label: "Desinstalou", tone: "bad" },
};

function Avatar({ name, src, size = 36 }: { name: string; src?: string | null; size?: number }) {
  const [failed, setFailed] = useState(false);
  const initial = (name || "?").trim().charAt(0).toUpperCase();
  return <span className="tx-us-avatar" style={{ width: size, height: size, fontSize: size * 0.42 }}>
    {src && !failed ? <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)}/> : initial}
  </span>;
}

function KindBadge({ kind, plan }: { kind: Kind; plan: string }) {
  const k = KIND[kind];
  return <span className={`tx-us-badge ${k.cls}`}>{k.label}{kind === "subscriber" || kind === "former" ? ` · ${plan.toUpperCase()}` : ""}</span>;
}

export default function AdminUserSearch() {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [open, setOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [active, setActive] = useState(0);
  const [selected, setSelected] = useState<Hit | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Busca enquanto digita (com pausa curta para não disparar a cada letra).
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) { setHits([]); setSearching(false); return; }
    const ctrl = new AbortController();
    setSearching(true);
    const t = setTimeout(async () => {
      try {
        const res = await authedFetch(`/api/admin/user-search?q=${encodeURIComponent(q)}`, { cache: "no-store", signal: ctrl.signal });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || "Não foi possível buscar agora.");
        setHits(data.results || []);
        setActive(0);
        setOpen(true);
        setError("");
      } catch (e: any) {
        if (e?.name !== "AbortError") setError(e?.message || "Não foi possível buscar agora.");
      } finally {
        if (!ctrl.signal.aborted) setSearching(false);
      }
    }, 280);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [query]);

  // Atalho "/" para focar a busca (desktop).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(tag)) { e.preventDefault(); inputRef.current?.focus(); }
    };
    // A lista fica num portal no <body>: o clique nela não conta como "fora".
    const onClick = (e: MouseEvent) => {
      const t = e.target as Node;
      if (boxRef.current?.contains(t) || listRef.current?.contains(t)) return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClick);
    return () => { window.removeEventListener("keydown", onKey); document.removeEventListener("mousedown", onClick); };
  }, []);

  const load = useCallback(async (hit: Hit) => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams();
      if (hit.email) params.set("email", hit.email);
      if (hit.id) params.set("id", hit.id);
      const res = await authedFetch(`/api/admin/user-search?${params}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Não foi possível carregar a atividade.");
      setDetail(data);
    } catch (e: any) {
      setError(e?.message || "Não foi possível carregar a atividade.");
      setDetail(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const pick = (hit: Hit) => {
    setSelected(hit);
    setOpen(false);
    setDetail(null);
    load(hit);
    requestAnimationFrame(() => panelRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") { setOpen(false); return; }
    if (!open || !hits.length) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => (a + 1) % hits.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => (a - 1 + hits.length) % hits.length); }
    else if (e.key === "Enter") { e.preventDefault(); pick(hits[active]); }
  };

  const showEmpty = open && !searching && query.trim().length >= 2 && !hits.length && !error;
  const listVisible = open && (hits.length > 0 || showEmpty);

  // Posição fixa logo abaixo da barra (acompanha rolagem e redimensionamento).
  useLayoutEffect(() => {
    if (!listVisible) return;
    const place = () => {
      const r = boxRef.current?.getBoundingClientRect();
      if (!r) return;
      const top = r.bottom + 8;
      setPos({ left: r.left, top, width: r.width, maxHeight: Math.max(180, Math.min(440, window.innerHeight - top - 16)) });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [listVisible]);

  return <section className="tx-us" aria-label="Buscar pessoa">
    <div className="tx-us-box" ref={boxRef}>
      <label className="tx-us-bar">
        <Search size={17} className="tx-us-bar-icon"/>
        <input ref={inputRef} className="tx-us-input" value={query} onChange={(e) => setQuery(e.target.value)} onFocus={() => hits.length && setOpen(true)} onKeyDown={onKeyDown}
          placeholder="Buscar pessoa por nome ou e-mail" aria-label="Buscar pessoa por nome ou e-mail" autoComplete="off" spellCheck={false}
          role="combobox" aria-expanded={open} aria-controls="tx-us-list"/>
        {searching ? <Loader2 size={16} className="tx-us-spin"/> : query ? <button type="button" className="tx-us-clear" onClick={() => { setQuery(""); setHits([]); inputRef.current?.focus(); }} aria-label="Limpar"><X size={15}/></button> : <kbd className="tx-us-kbd">/</kbd>}
      </label>
      {listVisible && pos && typeof document !== "undefined" && createPortal(<ul ref={listRef} id="tx-us-list" className="tx-us-list" role="listbox"
        style={{ left: pos.left, top: pos.top, width: pos.width, maxHeight: pos.maxHeight }}>
        {hits.map((hit, i) => <li key={`${hit.key}-${i}`} role="option" aria-selected={i === active}>
          <button type="button" className={i === active ? "is-active" : ""} onMouseEnter={() => setActive(i)}
            onMouseDown={(e) => e.preventDefault()} onClick={() => pick(hit)}>
            <Avatar name={hit.name} src={hit.avatar}/>
            <span className="tx-us-hit-main">
              <span className="tx-us-hit-name">{hit.name}</span>
              <span className="tx-us-hit-email">{hit.email || "sem e-mail"}</span>
            </span>
            <span className="tx-us-hit-side">
              <KindBadge kind={hit.kind} plan={hit.plan}/>
              <span className="tx-us-hit-meta">
                {hit.site && <span title="Conta no site"><Globe size={12}/></span>}
                {hit.extension && <span title="Usa a extensão"><Puzzle size={12}/></span>}
                {hit.lastSeen ? ago(hit.lastSeen) : ""}
              </span>
            </span>
          </button>
        </li>)}
        {showEmpty && <li className="tx-us-empty">Ninguém encontrado com “{query.trim()}”.</li>}
      </ul>, document.body)}
    </div>
    {error && !selected && <p className="tx-us-error">{error}</p>}

    {selected && <div ref={panelRef} className="tx-us-panel">
      <header className="tx-us-head">
        <Avatar name={detail?.profile.name || selected.name} src={detail?.profile.avatar || selected.avatar} size={52}/>
        <div className="tx-us-head-main">
          <h3>{detail?.profile.name || selected.name}</h3>
          <p>{(detail?.profile.emails.length ? detail.profile.emails : [selected.email || ""]).filter(Boolean).join(" · ")}</p>
          <div className="tx-us-head-badges">
            <KindBadge kind={detail?.profile.kind || selected.kind} plan={detail?.profile.plan || selected.plan}/>
            {detail?.profile.subscription?.cancelScheduled && <span className="tx-us-badge is-cancel">Cancelamento agendado</span>}
            {detail && <span className="tx-us-chip">{detail.profile.siteAccount ? "Conta no site" : "Só extensão"}</span>}
            {detail?.profile.createdAt && <span className="tx-us-chip">Desde {fmtDay(detail.profile.createdAt)}</span>}
          </div>
        </div>
        <div className="tx-us-head-actions">
          <button type="button" onClick={() => load(selected)} disabled={loading} aria-label="Atualizar"><RefreshCw size={15} className={loading ? "tx-us-spin" : ""}/></button>
          <button type="button" onClick={() => { setSelected(null); setDetail(null); }} aria-label="Fechar"><X size={16}/></button>
        </div>
      </header>

      {loading && !detail && <div className="tx-us-skeleton">{Array.from({ length: 6 }).map((_, i) => <span key={i}/>)}</div>}
      {error && <p className="tx-us-error">{error}</p>}
      {detail && <DetailBody d={detail}/>}
    </div>}
  </section>;
}

function DetailBody({ d }: { d: Detail }) {
  const [filter, setFilter] = useState<"all" | "action" | "open" | "system">("action");
  const signal = SIGNAL[d.usageSignal];
  const ext = EXT[d.extensionStatus.state];
  const sub = d.profile.subscription;
  const maxDaily = Math.max(1, ...d.daily.map((x) => x.count));
  const maxModule = Math.max(1, ...d.modules.map((m) => m.count));
  const items = useMemo(() => d.timeline.filter((t) => filter === "all" || t.kind === filter), [d.timeline, filter]);
  const groups = useMemo(() => {
    const map = new Map<string, TimelineItem[]>();
    for (const item of items.slice(0, 160)) {
      const key = fmtDay(item.at);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(item);
    }
    return [...map.entries()];
  }, [items]);
  const counts = useMemo(() => ({
    all: d.timeline.length,
    action: d.timeline.filter((t) => t.kind === "action").length,
    open: d.timeline.filter((t) => t.kind === "open").length,
    system: d.timeline.filter((t) => t.kind === "system").length,
  }), [d.timeline]);

  return <div className="tx-us-body">
    <div className={`tx-us-verdict tone-${signal.tone}`}>
      <span className="tx-us-verdict-dot"/>
      <div>
        <b>{signal.title}</b>
        <p>{signal.text}</p>
      </div>
      <span className="tx-us-verdict-when">Última ação real<br/><b>{d.last.actionAt ? ago(d.last.actionAt) : "nunca"}</b>{d.last.actionAt && d.last.aiAt === d.last.actionAt ? <><br/>no TubeX AI</> : null}</span>
    </div>

    {d.summary.eventsError && <p className="tx-us-error">Não consegui ler os eventos desta pessoa agora ({d.summary.eventsError}). Os números de uso abaixo podem estar zerados por isso; clique em atualizar.</p>}
    <div className="tx-us-kpis">
      <div><span><MousePointerClick size={13}/> Ações reais (30d)</span><b>{n(d.summary.realActions30)}</b><small>{n(d.summary.actions7)} nos últimos 7 dias</small></div>
      <div><span><Activity size={13}/> Dias ativos (30d)</span><b>{n(d.summary.activeDays30)}</b><small>{n(d.summary.sessions30)} sessões</small></div>
      <div><span><Bot size={13}/> TubeX AI</span><b>{n(d.summary.aiOk)}</b><small>{n(d.summary.aiCreditsMonth)} créditos no mês{d.summary.aiFailed ? ` · ${d.summary.aiFailed} falhas` : ""}</small></div>
      <div><span><Sparkles size={13}/> Intenção</span><b>{n(d.summary.quotaHits)}</b><small>limites · {n(d.summary.upgradeClicks)} cliques assinar · {n(d.summary.checkouts)} checkouts</small></div>
    </div>

    {(d.accounts?.length || 0) > 1 && <div className="tx-us-card">
      <h4><Globe size={14}/> E-mails desta pessoa</h4>
      <ul className="tx-us-accounts">
        {d.accounts!.map((a) => <li key={a.email}>
          <span className={`tx-us-use ${a.used ? "is-on" : ""}`}>{a.used ? "em uso" : "sem uso"}</span>
          <span className="tx-us-acc-main"><b>{a.email}</b><small>{a.via === "principal" ? "e-mail principal" : a.via === "mesma conta" ? "mesma conta" : "provável · mesmo nome completo"}</small></span>
          <span className="tx-us-acc-side">{a.lastActivityAt ? `último uso ${ago(a.lastActivityAt)}` : "nunca usou"}{a.actions30 ? ` · ${n(a.actions30)} ações (30d)` : ""}{a.extension === "active" ? " · extensão ligada" : a.extension === "silent" ? " · extensão sem sinal" : ""}</span>
        </li>)}
      </ul>
      {d.accounts!.some((a) => a.via !== "principal" && a.via !== "mesma conta") && <p className="tx-us-note">Vínculo pelo nome completo é provável, não confirmado: confira se é a mesma pessoa. A atividade abaixo soma todos os e-mails.</p>}
    </div>}

    <div className="tx-us-cards">
      <div className="tx-us-card">
        <h4><CalendarClock size={14}/> Assinatura</h4>
        <dl>
          <div><dt>Plano</dt><dd>{d.profile.kind === "free" ? "Free" : d.profile.plan.toUpperCase()}{sub?.amount ? ` · R$ ${sub.amount.toFixed(2).replace(".", ",")}/${sub.interval === "year" ? "ano" : "mês"}` : ""}</dd></div>
          {d.sitePlan && <div className={d.sitePlan.plan === "free" && d.profile.kind !== "free" ? "is-alert" : ""}><dt>No site</dt><dd title={d.sitePlan.emails.map((x) => `${x.email}: ${x.plan.toUpperCase()}${x.status ? ` (${x.status})` : ""}`).join("\n")}>{d.sitePlan.plan === "owner" ? "OWNER" : d.sitePlan.plan.toUpperCase()}{d.sitePlan.email ? ` · via ${d.sitePlan.email}` : ""}{d.sitePlan.ok === false ? " · sem resposta" : ""}</dd></div>}
          {d.sitePlan && d.sitePlan.plan === "free" && d.profile.kind !== "free" && <div className="is-alert"><dt>Atenção</dt><dd>Pagou com outro e-mail. Peça para vincular em Conta e assinatura. E-mails lidos: {d.sitePlan.emails.map((x) => x.email).join(", ") || "—"}</dd></div>}
          <div><dt>Assinou em</dt><dd>{d.profile.subscribedAt ? fmt(d.profile.subscribedAt) : d.profile.kind === "free" ? "—" : "não registrada"}</dd></div>
          {sub && <div><dt>Stripe</dt><dd>{sub.status}</dd></div>}
          {sub?.cancelScheduled && <div className="is-alert"><dt>Acesso até</dt><dd>{fmt(sub.accessUntil)}</dd></div>}
          {!sub?.cancelScheduled && sub?.periodEnd && ["active", "trialing", "past_due"].includes(sub.status) && <div><dt>Renova em</dt><dd>{fmtDay(sub.periodEnd)}</dd></div>}
          {sub?.endedAt && <div><dt>Encerrou</dt><dd>{fmt(sub.endedAt)}</dd></div>}
          {d.billing.cancellations[0] && <div><dt>Motivo</dt><dd>{d.billing.cancellations[0].reason || "não informado"}{d.billing.cancellations[0].feedback ? ` · “${d.billing.cancellations[0].feedback}”` : ""}</dd></div>}
        </dl>
      </div>
      <div className="tx-us-card">
        <h4><PlugZap size={14}/> Extensão</h4>
        <p className={`tx-us-ext tone-${ext.tone}`}>{d.extensionStatus.state === "uninstalled" ? <CircleSlash size={14}/> : <Puzzle size={14}/>} {ext.label}</p>
        <dl>
          {d.extensionStatus.uninstalledAt && <div className="is-alert"><dt>Desinstalou em</dt><dd>{fmt(d.extensionStatus.uninstalledAt)}</dd></div>}
          <div><dt>Último sinal automático</dt><dd>{d.extensionStatus.lastSeen ? `${fmt(d.extensionStatus.lastSeen)} (${ago(d.extensionStatus.lastSeen)})` : "—"}</dd></div>
          {d.extension[0]?.version && <div><dt>Versão</dt><dd>{d.extension[0].version}{d.extension.length > 1 ? ` · ${d.extension.length} instalações` : ""}</dd></div>}
        </dl>
        <p className="tx-us-note">O sinal automático vem da sincronização com o Chrome aberto. Ele mostra que a extensão está instalada, não que a pessoa usou.</p>
      </div>
      <div className="tx-us-card">
        <h4><Activity size={14}/> Últimos acessos</h4>
        <dl>
          <div><dt>Ação real</dt><dd>{fmt(d.last.actionAt)}</dd></div>
          <div><dt>Abriu módulo</dt><dd>{fmt(d.last.openAt)}</dd></div>
          <div><dt>Login no site</dt><dd>{fmt(d.last.loginAt)}</dd></div>
          <div><dt>TubeX AI</dt><dd>{fmt(d.last.aiAt)}</dd></div>
          <div><dt>Primeiro evento</dt><dd>{fmtDay(d.summary.firstEventAt)}</dd></div>
        </dl>
      </div>
    </div>

    <div className="tx-us-split">
      <div className="tx-us-card">
        <h4>Uso nos últimos 30 dias</h4>
        <div className="tx-us-bars" role="img" aria-label={`Ações por dia: ${d.daily.map((x) => x.count).join(", ")}`}>
          {d.daily.map((x) => <span key={x.day} title={`${x.day.split("-").reverse().join("/")}: ${x.count} ações`} style={{ height: `${Math.max(x.count ? 8 : 3, (x.count / maxDaily) * 100)}%` }} className={x.count ? "has" : ""}/>)}
        </div>
        <div className="tx-us-bars-axis"><span>{d.daily[0]?.day.split("-").reverse().slice(0, 2).join("/")}</span><span>hoje</span></div>
        <p className="tx-us-note">{n(d.summary.site)} ações no site · {n(d.summary.extension)} na extensão (todo o histórico)</p>
      </div>
      <div className="tx-us-card">
        <h4>Recursos mais usados</h4>
        {d.modules.length ? <ul className="tx-us-modules">
          {d.modules.slice(0, 7).map((m) => <li key={m.key}>
            <div><span>{m.name}</span><b>{n(m.count)}</b></div>
            <i><em style={{ width: `${(m.count / maxModule) * 100}%` }}/></i>
            <small>último {ago(m.lastAt)} · {n(m.count30)} em 30d</small>
          </li>)}
        </ul> : <p className="tx-us-note">Nenhum recurso usado registrado.</p>}
      </div>
    </div>

    <div className="tx-us-card">
      <div className="tx-us-tl-head">
        <h4>Linha do tempo</h4>
        <div className="tx-us-filters" role="tablist">
          {([["action", "Ações"], ["open", "Aberturas"], ["system", "Login e sistema"], ["all", "Tudo"]] as const).map(([k, label]) =>
            <button key={k} type="button" role="tab" aria-selected={filter === k} className={filter === k ? "is-active" : ""} onClick={() => setFilter(k)}>{label} <span>{counts[k]}</span></button>)}
        </div>
      </div>
      {groups.length ? <div className="tx-us-tl">
        {groups.map(([day, list]) => <div key={day} className="tx-us-tl-day">
          <p className="tx-us-tl-date">{fmtLongDay(list[0].at)}</p>
          <ul>
            {list.map((t, i) => <li key={`${t.at}-${i}`} className={`k-${t.kind}`}>
              <time>{fmtTime(t.at)}</time>
              <span className="tx-us-tl-dot"/>
              <span className="tx-us-tl-text"><b>{t.label}</b>{t.module ? <> · {t.module}</> : null}{t.detail ? <em> · {t.detail}</em> : null}{(d.accounts?.length || 0) > 1 && t.email ? <em className="tx-us-tl-email"> · {t.email}</em> : null}</span>
              <span className={`tx-us-src s-${t.surface}`}>{t.surface === "site" ? "Site" : t.surface === "extension" ? "Extensão" : "—"}</span>
            </li>)}
          </ul>
        </div>)}
      </div> : <p className="tx-us-note">Nada nesta categoria.</p>}
      <p className="tx-us-note">
        Mostrando os {n(Math.min(d.timeline.length, 250))} eventos mais recentes de {n(d.summary.events)} desta pessoa (consulta direta, sem o recorte de 20 mil do painel).
        {d.summary.truncated ? " Histórico muito longo: parte dos eventos mais antigos ficou de fora." : ""}
      </p>
    </div>
  </div>;
}
