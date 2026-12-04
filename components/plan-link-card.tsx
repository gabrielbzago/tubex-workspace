"use client";

import { useEffect, useState } from "react";
import { BadgeCheck, Link2, Loader2, MailCheck } from "lucide-react";
import { supabase } from "@/lib/supabase";

/**
 * [fix plano 2026-12-04] "Assinei com outro e-mail" — fica em Conta e assinatura.
 * Quem pagou (geralmente pela extensão) com um e-mail diferente do login do site
 * confirma o e-mail da compra com um código e o plano passa a valer aqui.
 */
export default function PlanLinkCard({ plan, planEmail, loginEmail }: { plan: string; planEmail: string | null; loginEmail: string }) {
  const [linked, setLinked] = useState<string[]>([]);
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [step, setStep] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const isFree = !plan || plan === "free";
  const foundElsewhere = !isFree && planEmail && planEmail !== loginEmail.toLowerCase();

  async function call(method: "GET" | "POST", body?: unknown) {
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) throw new Error("Sua sessão expirou. Entre novamente.");
    const res = await fetch("/api/account/plan-link", {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload?.error || "Não foi possível concluir agora.");
    return payload;
  }

  useEffect(() => { call("GET").then((p) => setLinked(Array.isArray(p?.linked) ? p.linked : [])).catch(() => {}); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function send() {
    setBusy(true); setError(""); setMessage("");
    try {
      const p = await call("POST", { action: "send", email });
      setToken(p?.token || null); setStep("code"); setCode("");
      setMessage(p?.message || "Enviamos um código para esse e-mail.");
    } catch (e: any) { setError(e?.message || "Erro ao enviar o código."); }
    finally { setBusy(false); }
  }

  async function verify() {
    setBusy(true); setError("");
    try {
      const p = await call("POST", { action: "verify", email, code, token });
      setLinked(Array.isArray(p?.linked) ? p.linked : linked);
      setMessage(p?.plan && p.plan !== "free" ? `Pronto! Plano ${String(p.plan).toUpperCase()} vinculado a esta conta.` : "E-mail vinculado.");
      setStep("email"); setEmail(""); setCode(""); setToken(null); setOpen(false);
      window.dispatchEvent(new Event("tubex-plan-refresh"));
    } catch (e: any) { setError(e?.message || "Código inválido."); }
    finally { setBusy(false); }
  }

  if (!isFree && !foundElsewhere && !linked.length) return null;

  return (
    <section className="tx-surface tx-plan-link max-w-3xl rounded-[22px] p-5 sm:p-7">
      <div className="tx-plan-link-head">
        <span className="tx-plan-link-icon">{isFree ? <Link2 size={18}/> : <BadgeCheck size={18}/>}</span>
        <div className="min-w-0">
          <p className="tx-kicker">{isFree ? "Já é assinante?" : "Assinatura vinculada"}</p>
          <h2 className="mt-1 text-lg font-black sm:text-xl">
            {isFree ? <>Assinou com <span className="tx-gold">outro e-mail</span>?</> : <>Plano encontrado em <span className="tx-gold">{planEmail}</span></>}
          </h2>
          <p className="mt-1 text-xs leading-5 text-[var(--tx-muted)] sm:text-sm">
            {isFree
              ? "Se você pagou pela extensão ou com um e-mail diferente deste login, confirme o e-mail da compra e o seu plano passa a valer no site também."
              : "Seu plano é lido de todos os e-mails ligados a esta conta."}
          </p>
        </div>
      </div>

      {linked.length > 0 && (
        <ul className="tx-plan-link-list">
          {linked.map((item) => <li key={item}><MailCheck size={14}/><span className="truncate">{item}</span></li>)}
        </ul>
      )}

      {message && <p className="tx-plan-link-note is-ok" role="status">{message}</p>}
      {error && <p className="tx-plan-link-note is-error" role="alert">{error}</p>}

      {isFree && !open && (
        <button type="button" onClick={() => { setOpen(true); setMessage(""); setError(""); }} className="tx-btn tx-btn-gold mt-4 w-full sm:w-auto">
          Vincular e-mail da assinatura
        </button>
      )}

      {isFree && open && (
        <form className="tx-plan-link-form" onSubmit={(e) => { e.preventDefault(); if (!busy) step === "email" ? send() : verify(); }}>
          {step === "email" ? (
            <label className="tx-plan-link-field">
              <span>E-mail usado no pagamento</span>
              <input type="email" inputMode="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="voce@exemplo.com"/>
            </label>
          ) : (
            <label className="tx-plan-link-field">
              <span>Código enviado para {email}</span>
              <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="000000" className="is-code"/>
            </label>
          )}
          <div className="tx-plan-link-actions">
            <button type="submit" disabled={busy || (step === "code" && code.length !== 6)} className="tx-btn tx-btn-primary">
              {busy && <Loader2 size={15} className="tx-plan-link-spin"/>}
              {step === "email" ? "Enviar código" : "Confirmar"}
            </button>
            <button type="button" className="tx-btn tx-btn-secondary" onClick={() => { if (step === "code") { setStep("email"); setCode(""); } else { setOpen(false); } setError(""); }}>
              {step === "code" ? "Trocar e-mail" : "Cancelar"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
