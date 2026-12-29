"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { supabase } from "@/lib/supabase";
import { CheckCircle2, Mail, RefreshCw, Send, Trophy } from "lucide-react";

type Drip = { id: string; subject: string; per_day: number; status: string; total: number; sent: number; last_run_on: string | null; last_error: string | null };
type CampaignData = { campaigns?: Drip[] | null; quota?: { limit: number; used: number } | null; maxPerDay?: number; oldest?: { email: string; since: string | null }[]; detail?: string; filterError?: string | null; recipients: number; emailReady: boolean; recent: { id: number; email: string; kind: string; status: string; created_at: string; error: string | null }[] };
const REVIEW_URL = "https://chromewebstore.google.com/detail/tubex-seo-analyzer-for-yo/lgddmmhnmkmkfhaodogcoecdecegemgk/reviews";
function testResult(payload: any) {
  if (!payload.sent) return `O teste não foi enviado${payload.error ? `: ${payload.error}` : ". Veja os envios recentes."}`;
  const to = payload.to || "seu e-mail";
  if (payload.lastEvent === "delivered") return `Teste entregue em ${to}. Se não estiver na caixa de entrada, olhe em Spam e Promoções.`;
  if (["bounced", "suppressed", "failed", "complained"].includes(payload.lastEvent)) return `O Resend não conseguiu entregar em ${to} (${payload.lastEvent}). Abra Emails no painel do Resend para ver o motivo.`;
  return `O Resend aceitou o teste para ${to}, mas ainda não confirmou a entrega. Confira em 1 ou 2 minutos, também em Spam e Promoções.`;
}
export default function AdminEmailCampaigns() {
  const [data, setData] = useState<CampaignData | null>(null);
  const [subject, setSubject] = useState("");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [testingAchievement, setTestingAchievement] = useState(false);
  const [message, setMessage] = useState("");
  const [testMessage, setTestMessage] = useState("");
  // [08/12/2026] Filtros (tempo de uso e plano), teste para mim e modelo pronto.
  const [minDays, setMinDays] = useState(0);
  const [audience, setAudience] = useState<"all" | "paid" | "free">("all");
  const [mode, setMode] = useState<"drip" | "once">("drip");
  const [perDayText, setPerDayText] = useState("10");
  const maxPerDay = data?.maxPerDay || 85;
  const perDay = Math.floor(Number(perDayText));
  const perDayOk = perDay >= 1 && perDay <= maxPerDay;
  const total = data?.recipients || 0;
  const [testing, setTesting] = useState(false);
  const missing = subject.trim().length < 3 ? "Preencha o assunto do e-mail para liberar o envio." : content.trim().length < 5 ? "Escreva a mensagem para liberar o envio." : "";
  const [campaignType, setCampaignType] = useState<"marketing" | "feedback">("marketing");
  function applyReviewTemplate() {
    setSubject("30 segundos para ajudar o TubeX? 🙏");
    setContent(`Aqui é o Gabriel, criador do TubeX. Você já está usando a extensão há alguns dias e eu queria muito saber o que está achando.\n\nSe o TubeX está te ajudando com seus vídeos, uma avaliação na Chrome Web Store faz uma diferença enorme para outros criadores nos encontrarem:\n\n👉 Avaliar o TubeX: ${REVIEW_URL}\n\nE se alguma coisa não estiver legal, responda este e-mail. Eu leio todos pessoalmente e uso para decidir as próximas melhorias.\n\nObrigado por fazer parte disso!\nGabriel, TubeX`);
    setMinDays(7);
    setCampaignType("feedback");
  }
  async function sendTest() {
    if (missing) { setMessage(missing); return; }
    setTesting(true); setMessage("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Sessão expirada.");
      const response = await fetch("/api/admin/email-campaigns", { method: "POST", headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ subject, content, test: true, type: campaignType }) });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Falha no teste.");
      setMessage(testResult(payload));
      await load();
    } catch (error: any) { setMessage(error.message || "Falha no teste."); }
    finally { setTesting(false); }
  }
  // Só vale a resposta do último filtro escolhido.
  const loadSeq = useRef(0);
  const [counting, setCounting] = useState(false);
  async function load() {
    const seq = ++loadSeq.current;
    setCounting(true);
    try {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) return;
    const response = await fetch(`/api/admin/email-campaigns?minDays=${minDays}&audience=${audience}&type=${campaignType}`, { headers: { Authorization: `Bearer ${session.access_token}` }, cache: "no-store" });
    const payload = await response.json();
    if (seq !== loadSeq.current) return;
    if (response.ok) setData(payload); else setMessage(payload.error || "Não foi possível carregar a lista.");
    } catch { if (seq === loadSeq.current) setMessage("Não foi possível carregar a lista."); }
    finally { if (seq === loadSeq.current) setCounting(false); }
  }
  useEffect(() => { void load(); }, [minDays, audience, campaignType]);
  async function send(event: FormEvent) {
    event.preventDefault();
    if (mode === "drip") { await schedule(); return; }
    if (!window.confirm(campaignType === "feedback" ? `Enviar este pedido de opinião para ${data?.recipients || 0} usuários? Quem se descadastrou fica de fora.` : `Enviar este e-mail para ${data?.recipients || 0} contas com e-mail habilitado?`)) return;
    setBusy(true); setMessage("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Sessão expirada.");
      const response = await fetch("/api/admin/email-campaigns", { method: "POST", headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ subject, content, minDays, audience, type: campaignType }) });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Falha no envio.");
      setMessage(`Envio concluído: ${payload.sent} enviados e ${payload.failed} falharam.${payload.error ? ` Motivo: ${payload.error}` : ""}`);
      if (!payload.failed) { setSubject(""); setContent(""); }
      await load();
    } catch (error: any) { setMessage(error.message || "Falha no envio."); }
    finally { setBusy(false); }
  }
  async function callCampaign(body: Record<string, unknown>) {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error("Sessão expirada.");
    const response = await fetch("/api/admin/email-campaigns", { method: "POST", headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || "Não foi possível concluir.");
    return payload;
  }
  async function schedule() {
    if (!window.confirm(`Enviar para ${total} pessoas, ${perDay} por dia, dos mais antigos para os mais novos? Os primeiros ${Math.min(perDay, total)} saem agora.`)) return;
    setBusy(true); setMessage("");
    try {
      const payload = await callCampaign({ action: "schedule", subject, content, minDays, audience, type: campaignType, perDay });
      setMessage(payload.note ? `Campanha criada. ${payload.note}` : payload.left ? `Campanha criada: ${payload.sent} enviados agora e ${payload.left} na fila. Continua sozinha todo dia, entre 10h e 11h.` : `Campanha concluída: ${payload.sent} enviados.`);
      setSubject(""); setContent("");
    } catch (error: any) { setMessage(error.message || "Falha ao agendar."); }
    finally { setBusy(false); await load(); }
  }
  async function changeDrip(id: string, action: "pause" | "resume" | "cancel") {
    if (action === "cancel" && !window.confirm("Cancelar esta campanha? Quem ainda não recebeu não vai receber.")) return;
    setBusy(true); setMessage("");
    try { await callCampaign({ action, id }); } catch (error: any) { setMessage(error.message); }
    finally { setBusy(false); await load(); }
  }
  async function testAchievementEmail() {
    setTestingAchievement(true); setTestMessage("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Sessão expirada.");
      const response = await fetch("/api/achievements/test-email", { method: "POST", headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ ownerTest: true }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error === "resend_not_configured" ? "Configure RESEND_API_KEY e RESEND_FROM_EMAIL na Vercel e publique novamente." : result.error === "no_unlocked_achievement" ? "Não há conquistas ativas no catálogo para usar como demonstração." : result.error || "Não foi possível enviar o teste.");
      setTestMessage(`Teste enviado para ${result.to} com o modelo “${result.achievement}”${result.sample ? " (exemplo do catálogo)" : ""}. Confira sua caixa de entrada e o spam.`);
      await load();
    } catch (error: any) { setTestMessage(error.message || "Falha ao enviar o teste de conquista."); }
    finally { setTestingAchievement(false); }
  }
  return <div className="space-y-4">
    <section className="tx-surface rounded-2xl p-5"><div className="flex flex-wrap items-start justify-between gap-3"><div><p className="tx-kicker">RELACIONAMENTO COM USUÁRIOS</p><h1 className="mt-2 text-2xl font-black">E-mails e campanhas</h1><p className="mt-1 text-xs text-[var(--tx-muted)]">Anúncios e novidades para contas que ativaram o consentimento de marketing. Conquistas são notificadas automaticamente conforme a preferência do usuário.</p></div><button type="button" onClick={()=>void load()} className="tx-btn tx-btn-secondary"><RefreshCw size={14}/> Atualizar</button></div>
      <div className="mt-4 rounded-xl bg-[var(--tx-surface-2)] p-3 text-sm"><Mail className="mr-2 inline" size={16}/><b>{data?.recipients ?? "—"}</b> destinatários habilitados · {data?.emailReady ? "Resend configurado" : "Faltam RESEND_API_KEY ou RESEND_FROM_EMAIL"}{data?.quota && <> · Cota de hoje: <b>{data.quota.used} de {data.quota.limit}</b> usados (renova às 21h)</>}</div>
    </section>
    <section className="tx-surface rounded-2xl p-5"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-lg font-black">Nova campanha</h2><button type="button" onClick={applyReviewTemplate} className="tx-btn tx-btn-secondary">Usar modelo: pedir avaliação na loja</button></div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs"><span className="text-[var(--tx-muted)]">Tipo:</span>
        <select value={campaignType} onChange={e=>setCampaignType(e.target.value as any)} className="rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"><option value="marketing">Novidades e ofertas (só quem aceitou)</option><option value="feedback">Pedido de opinião / avaliação (todos, menos descadastrados)</option></select>
        <span className="text-[var(--tx-muted)]">Enviar para:</span>
        <select value={audience} onChange={e=>setAudience(e.target.value as any)} className="rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"><option value="all">Todos os planos</option><option value="paid">Só pagantes</option><option value="free">Só Free</option></select>
        <select value={minDays} onChange={e=>setMinDays(Number(e.target.value))} className="rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"><option value={0}>Qualquer tempo de uso</option><option value={7}>Usa há 7+ dias</option><option value={14}>Usa há 14+ dias</option><option value={30}>Usa há 30+ dias</option><option value={60}>Usa há 60+ dias</option></select>
        <span className="font-bold">{counting ? "Contando…" : data?.filterError ? data.filterError : `${data?.recipients ?? "—"} destinatários${campaignType === "marketing" ? " (só quem aceitou receber novidades)" : ""}`}</span></div>
      {!counting&&!data?.filterError&&data?.detail&&<p className="mt-2 text-xs text-[var(--tx-muted)]">{data.detail}</p>}
      <form onSubmit={send} className="mt-4 space-y-3"><input value={subject} onChange={e=>setSubject(e.target.value)} maxLength={160} placeholder="Assunto do e-mail" className="w-full rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-3 text-sm"/><textarea value={content} onChange={e=>setContent(e.target.value)} maxLength={12000} rows={8} placeholder="Escreva o anúncio ou a novidade. Texto simples; as quebras de linha serão preservadas." className="w-full rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-3 text-sm"/><div className="flex flex-wrap items-center justify-between gap-3"><p className="text-[11px] text-[var(--tx-muted)]">O e-mail já começa com “Olá, nome!”. Links https:// viram clicáveis. {campaignType === "feedback" ? "Pedido de opinião: vai para todos os usuários, com link para descadastrar. Use só para pedir opinião ou avaliação, nunca para ofertas." : "Novidades e ofertas: só recebe quem ativou novidades por e-mail."}</p><div className="flex flex-wrap gap-2"><button type="button" onClick={()=>void sendTest()} disabled={testing||busy||!data?.emailReady} className="tx-btn tx-btn-secondary">{testing?"Enviando…":"Enviar teste para mim"}</button><button disabled={busy||counting||(mode==="drip"&&(!perDayOk||!data?.campaigns))||!data?.emailReady||!!data?.filterError||!data?.recipients||subject.trim().length<3||content.trim().length<5} className="tx-btn tx-btn-primary"><Send size={14}/>{busy?"Enviando…":mode==="drip"?`Enviar ${perDayOk?perDay:"—"} por dia`:`Enviar para ${data?.recipients||0}`}</button></div></div><div className="flex flex-wrap items-center gap-2 text-xs"><span className="text-[var(--tx-muted)]">Como enviar:</span>
        <select value={mode} onChange={e=>setMode(e.target.value as any)} className="rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"><option value="drip">Aos poucos, por dia</option><option value="once">Tudo de uma vez</option></select>
        {mode==="drip"&&<><input type="number" min={1} max={maxPerDay} value={perDayText} onChange={e=>setPerDayText(e.target.value)} aria-label="E-mails por dia" className="w-20 rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-2"/><span className="text-[var(--tx-muted)]">{perDayOk ? `por dia, dos mais antigos para os mais novos${total ? `. Termina em ${Math.ceil(total/perDay)} dia(s).` : "."}` : `Escolha de 1 a ${maxPerDay} por dia.`}</span></>}</div>
      {mode==="drip"&&!counting&&!!data?.oldest?.length&&<p className="text-[11px] text-[var(--tx-muted)]">Primeiros da fila: {data.oldest.map(r=>`${r.email}${r.since?` (desde ${new Date(r.since).toLocaleDateString("pt-BR",{timeZone:"America/Sao_Paulo"})})`:""}`).join(", ")}</p>}
      {mode==="drip"&&data?.campaigns===null&&<p className="text-xs font-bold text-[var(--tx-accent)]">Para enviar aos poucos, rode antes o SQL supabase/tubex-email-campaigns-20261229.sql no Supabase.</p>}
      {missing&&<p className="text-xs font-bold text-[var(--tx-accent)]">{missing}</p>}</form>{message&&<p className="mt-3 rounded-xl bg-[var(--tx-surface-2)] p-3 text-xs">{message}</p>}</section>
    {!!data?.campaigns?.length&&<section className="tx-surface rounded-2xl p-5"><h2 className="text-lg font-black">Campanhas aos poucos</h2><div className="mt-3 space-y-2">{data.campaigns.map(c=><div key={c.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--tx-surface-2)] p-3 text-xs"><div><b>{c.subject}</b><p className="mt-1 text-[var(--tx-muted)]">{c.sent} de {Math.max(c.total,c.sent)} enviados · {c.per_day} por dia · {({active:"em andamento",paused:"pausada",done:"concluída",canceled:"cancelada"} as Record<string,string>)[c.status]||c.status}{c.last_error?` · ${c.last_error}`:""}</p></div>{(c.status==="active"||c.status==="paused")&&<div className="flex gap-2"><button type="button" disabled={busy} onClick={()=>void changeDrip(c.id,c.status==="active"?"pause":"resume")} className="tx-btn tx-btn-secondary">{c.status==="active"?"Pausar":"Continuar"}</button><button type="button" disabled={busy} onClick={()=>void changeDrip(c.id,"cancel")} className="tx-btn tx-btn-secondary">Cancelar</button></div>}</div>)}</div></section>}
    <section className="tx-surface rounded-2xl p-5"><div className="flex flex-wrap items-center justify-between gap-4"><div><p className="tx-kicker">TESTE DE ENTREGA</p><h2 className="mt-1 flex items-center gap-2 text-lg font-black"><Trophy size={18} className="text-[var(--tx-accent)]"/> E-mail de conquista</h2><p className="mt-1 max-w-2xl text-xs leading-5 text-[var(--tx-muted)]">Envia uma demonstração apenas para o e-mail da sua conta Owner. Usa sua conquista mais recente ou uma conquista ativa de exemplo. Os avisos reais são enviados a cada usuário quando desbloqueia uma conquista, respeitando as preferências de e-mail dele.</p></div><button type="button" onClick={() => void testAchievementEmail()} disabled={testingAchievement||!data?.emailReady} className="tx-btn tx-btn-primary"><CheckCircle2 size={14} className={testingAchievement?"animate-pulse":""}/>{testingAchievement?"Enviando teste…":"Enviar teste para mim"}</button></div>{testMessage&&<p className="mt-3 rounded-xl bg-[var(--tx-surface-2)] p-3 text-xs">{testMessage}</p>}</section>
    <section className="tx-surface rounded-2xl p-5"><h2 className="text-lg font-black">Envios recentes</h2><div className="mt-3 max-h-80 overflow-auto">{data?.recent.length?<table className="w-full text-left text-xs"><thead><tr className="text-[var(--tx-muted)]"><th className="py-2">Destinatário</th><th>Status</th><th>Data</th></tr></thead><tbody>{data.recent.map(row=><tr key={row.id} className="border-t border-[var(--tx-border)]"><td className="py-2">{row.email}</td><td>{row.status}{row.error?` · ${row.error}`:""}</td><td>{new Date(row.created_at).toLocaleString("pt-BR",{timeZone:"America/Sao_Paulo"})}</td></tr>)}</tbody></table>:<p className="py-4 text-xs text-[var(--tx-muted)]">Nenhuma campanha enviada.</p>}</div></section>
  </div>;
}
