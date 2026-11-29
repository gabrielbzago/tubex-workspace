"use client";
import { useEffect, useState, type FormEvent } from "react";
import { supabase } from "@/lib/supabase";
import { CheckCircle2, Mail, RefreshCw, Send, Trophy } from "lucide-react";

type CampaignData = { recipients: number; emailReady: boolean; recent: { id: number; email: string; kind: string; status: string; created_at: string; error: string | null }[] };
export default function AdminEmailCampaigns() {
  const [data, setData] = useState<CampaignData | null>(null);
  const [subject, setSubject] = useState("");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [testingAchievement, setTestingAchievement] = useState(false);
  const [message, setMessage] = useState("");
  const [testMessage, setTestMessage] = useState("");
  async function load() {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) return;
    const response = await fetch("/api/admin/email-campaigns", { headers: { Authorization: `Bearer ${session.access_token}` }, cache: "no-store" });
    const payload = await response.json();
    if (response.ok) setData(payload); else setMessage(payload.error || "Não foi possível carregar a lista.");
  }
  useEffect(() => { void load(); }, []);
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!window.confirm(`Enviar este e-mail para ${data?.recipients || 0} contas com e-mail habilitado?`)) return;
    setBusy(true); setMessage("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error("Sessão expirada.");
      const response = await fetch("/api/admin/email-campaigns", { method: "POST", headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ subject, content }) });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Falha no envio.");
      setMessage(`Envio concluído: ${payload.sent} enviados e ${payload.failed} falharam.`);
      setSubject(""); setContent(""); await load();
    } catch (error: any) { setMessage(error.message || "Falha no envio."); }
    finally { setBusy(false); }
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
      <div className="mt-4 rounded-xl bg-[var(--tx-surface-2)] p-3 text-sm"><Mail className="mr-2 inline" size={16}/><b>{data?.recipients ?? "—"}</b> destinatários habilitados · {data?.emailReady ? "Resend configurado" : "Faltam RESEND_API_KEY ou RESEND_FROM_EMAIL"}</div>
    </section>
    <section className="tx-surface rounded-2xl p-5"><h2 className="text-lg font-black">Nova campanha</h2><form onSubmit={send} className="mt-4 space-y-3"><input value={subject} onChange={e=>setSubject(e.target.value)} maxLength={160} placeholder="Assunto do e-mail" className="w-full rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-3 text-sm"/><textarea value={content} onChange={e=>setContent(e.target.value)} maxLength={12000} rows={8} placeholder="Escreva o anúncio ou a novidade. Texto simples; as quebras de linha serão preservadas." className="w-full rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-3 text-sm"/><div className="flex flex-wrap items-center justify-between gap-3"><p className="text-[11px] text-[var(--tx-muted)]">Somente usuários com consentimento de marketing ativo recebem a campanha.</p><button disabled={busy||!data?.emailReady||subject.trim().length<3||content.trim().length<5} className="tx-btn tx-btn-primary"><Send size={14}/>{busy?"Enviando…":`Enviar para ${data?.recipients||0}`}</button></div></form>{message&&<p className="mt-3 rounded-xl bg-[var(--tx-surface-2)] p-3 text-xs">{message}</p>}</section>
    <section className="tx-surface rounded-2xl p-5"><div className="flex flex-wrap items-center justify-between gap-4"><div><p className="tx-kicker">TESTE DE ENTREGA</p><h2 className="mt-1 flex items-center gap-2 text-lg font-black"><Trophy size={18} className="text-[var(--tx-accent)]"/> E-mail de conquista</h2><p className="mt-1 max-w-2xl text-xs leading-5 text-[var(--tx-muted)]">Envia uma demonstração apenas para o e-mail da sua conta Owner. Usa sua conquista mais recente ou uma conquista ativa de exemplo. Os avisos reais são enviados a cada usuário quando desbloqueia uma conquista, respeitando as preferências de e-mail dele.</p></div><button type="button" onClick={() => void testAchievementEmail()} disabled={testingAchievement||!data?.emailReady} className="tx-btn tx-btn-primary"><CheckCircle2 size={14} className={testingAchievement?"animate-pulse":""}/>{testingAchievement?"Enviando teste…":"Enviar teste para mim"}</button></div>{testMessage&&<p className="mt-3 rounded-xl bg-[var(--tx-surface-2)] p-3 text-xs">{testMessage}</p>}</section>
    <section className="tx-surface rounded-2xl p-5"><h2 className="text-lg font-black">Envios recentes</h2><div className="mt-3 max-h-80 overflow-auto">{data?.recent.length?<table className="w-full text-left text-xs"><thead><tr className="text-[var(--tx-muted)]"><th className="py-2">Destinatário</th><th>Status</th><th>Data</th></tr></thead><tbody>{data.recent.map(row=><tr key={row.id} className="border-t border-[var(--tx-border)]"><td className="py-2">{row.email}</td><td>{row.status}{row.error?` · ${row.error}`:""}</td><td>{new Date(row.created_at).toLocaleString("pt-BR",{timeZone:"America/Sao_Paulo"})}</td></tr>)}</tbody></table>:<p className="py-4 text-xs text-[var(--tx-muted)]">Nenhuma campanha enviada.</p>}</div></section>
  </div>;
}
