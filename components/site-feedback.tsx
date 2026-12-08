"use client";
import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { MessageSquare, X } from "lucide-react";

// Feedback no site (08/12/2026): botão discreto no canto do painel e um
// convite único depois da 5ª visita. Mesmo banco e mesmo painel da extensão.
const LABELS = ["", "Muito ruim", "Ruim", "Ok", "Bom", "Excelente"];
const VISITS_KEY = "tubex-feedback-visits";
const DONE_KEY = "tubex-feedback-asked";

export default function SiteFeedback({ plan }: { plan: string }) {
  const [open, setOpen] = useState(false);
  const [invite, setInvite] = useState(false);
  const [rating, setRating] = useState(0);
  const [hover, setHover] = useState(0);
  const [comment, setComment] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">("idle");

  useEffect(() => {
    try {
      const visits = Number(localStorage.getItem(VISITS_KEY) || 0) + 1;
      localStorage.setItem(VISITS_KEY, String(visits));
      if (visits >= 5 && !localStorage.getItem(DONE_KEY)) {
        const t = setTimeout(() => setInvite(true), 20_000);
        return () => clearTimeout(t);
      }
    } catch {}
  }, []);

  const markAsked = () => { try { localStorage.setItem(DONE_KEY, new Date().toISOString()); } catch {} };
  const show = () => { setOpen(true); setInvite(false); markAsked(); };
  const hide = () => { setOpen(false); if (state === "done") { setState("idle"); setRating(0); setComment(""); } };

  async function send() {
    if (!rating) return;
    setState("sending");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) headers.Authorization = `Bearer ${session.access_token}`;
      const r = await fetch("/api/extension/feedback", {
        method: "POST", headers,
        body: JSON.stringify({ kind: "rating", rating, comment, plan, version: "site", page: `site${window.location.pathname}`, email: session?.user?.email || "" }),
      });
      const j = await r.json().catch(() => ({}));
      setState(j?.ok ? "done" : "error");
    } catch { setState("error"); }
  }

  return <>
    {invite && !open && <div className="fixed bottom-20 right-5 z-[60] w-[290px] rounded-2xl border border-[var(--tx-border)] bg-[var(--tx-surface)] p-4 text-sm shadow-2xl">
      <button type="button" aria-label="Fechar" onClick={() => { setInvite(false); markAsked(); }} className="absolute right-3 top-3 text-[var(--tx-muted)]"><X size={14} /></button>
      <p className="pr-5 font-bold">Como está sendo o TubeX?</p>
      <p className="mt-1 text-xs text-[var(--tx-muted)]">Leva 10 segundos e ajuda a decidir o que melhorar primeiro.</p>
      <button type="button" onClick={show} className="tx-btn tx-btn-primary mt-3 w-full justify-center">Dar minha nota</button>
    </div>}
    <button type="button" onClick={() => open ? hide() : show()} className="fixed bottom-5 right-5 z-[60] flex items-center gap-2 rounded-full border border-[var(--tx-border)] bg-[var(--tx-surface)] px-4 py-2 text-xs font-bold shadow-lg hover:border-[var(--tx-accent)]" aria-label="Enviar feedback"><MessageSquare size={14} /> Feedback</button>
    {open && <div role="dialog" aria-label="Enviar feedback" className="fixed bottom-20 right-5 z-[61] w-[340px] max-w-[calc(100vw-40px)] rounded-2xl border border-[var(--tx-border)] bg-[var(--tx-surface)] p-5 shadow-2xl">
      <button type="button" aria-label="Fechar" onClick={hide} className="absolute right-3 top-3 text-[var(--tx-muted)]"><X size={16} /></button>
      {state === "done" ? <><p className="text-base font-black">Obrigado!</p><p className="mt-1 text-xs text-[var(--tx-muted)]">Recebemos seu feedback.</p></> : <>
        <p className="pr-6 text-base font-black">Como está sendo o TubeX?</p>
        <p className="mt-1 text-xs text-[var(--tx-muted)]">Conte o que está bom, o que falta ou o que deu errado.</p>
        <div className="mt-3 flex gap-1" role="radiogroup" aria-label="Nota de 1 a 5">
          {[1, 2, 3, 4, 5].map(n => <button key={n} type="button" role="radio" aria-checked={rating === n} aria-label={`${n} de 5`} onMouseEnter={() => setHover(n)} onMouseLeave={() => setHover(0)} onClick={() => setRating(n)} className="text-3xl leading-none transition-transform hover:scale-110" style={{ color: n <= (hover || rating) ? "#FACC15" : "var(--tx-border)" }}>★</button>)}
        </div>
        <p className="mt-1 h-4 text-xs font-bold text-[var(--tx-accent)]">{LABELS[hover || rating]}</p>
        <textarea value={comment} onChange={e => setComment(e.target.value)} maxLength={2000} rows={4} placeholder="Comentário (opcional)" className="mt-2 w-full rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-3 text-sm" />
        {state === "error" && <p className="mt-2 text-xs text-red-400">Não consegui enviar agora. Tente de novo em instantes.</p>}
        <button type="button" disabled={!rating || state === "sending"} onClick={() => void send()} className="tx-btn tx-btn-primary mt-3 w-full justify-center">{state === "sending" ? "Enviando…" : "Enviar"}</button>
      </>}
    </div>}
  </>;
}
