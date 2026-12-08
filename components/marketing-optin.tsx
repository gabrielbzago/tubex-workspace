"use client";
import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { Mail, X } from "lucide-react";

// Primeiro login (08/12/2026): pergunta opcional, caixa DESMARCADA, aparece uma
// vez por conta (user_metadata.tubex_marketing_asked) e nunca bloqueia nada.
// Marcar grava marketing_enabled = true. Não marcar não desliga um aceite antigo.
export default function MarketingOptIn({ userId }: { userId: string }) {
  const [show, setShow] = useState(false);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);
  const localKey = `tubex-marketing-asked:${userId}`;

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    (async () => {
      try {
        if (localStorage.getItem(localKey)) return;
        const { data } = await supabase.auth.getUser();
        if (cancelled || data.user?.user_metadata?.tubex_marketing_asked) return;
        // Já aceitou (aqui ou na extensão): não pergunta.
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.access_token) {
          const r = await fetch("/api/achievements", { method: "POST", headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ action: "marketing_status" }) }).then(x => x.json()).catch(() => null);
          if (r?.marketing_enabled === true) { try { localStorage.setItem(localKey, "1"); } catch {} return; }
        }
        if (cancelled) return;
        timer = setTimeout(() => { if (!cancelled) setShow(true); }, 4000);
      } catch {}
    })();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [userId]);

  async function finish(save: boolean) {
    setSaving(true);
    try {
      if (save && checked) {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.access_token) {
          await fetch("/api/achievements", { method: "POST", headers: { Authorization: `Bearer ${session.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ action: "set_marketing", marketing_enabled: true }) });
        }
      }
    } catch {}
    try { localStorage.setItem(localKey, "1"); } catch {}
    try { await supabase.auth.updateUser({ data: { tubex_marketing_asked: new Date().toISOString() } }); } catch {}
    setSaving(false);
    setShow(false);
  }

  if (!show) return null;
  return <div role="dialog" aria-label="Preferência de e-mail" className="fixed bottom-5 left-5 z-[60] w-[330px] max-w-[calc(100vw-40px)] rounded-2xl border border-[var(--tx-border)] bg-[var(--tx-surface)] p-4 text-sm shadow-2xl lg:left-[268px]">
    <button type="button" aria-label="Fechar" onClick={() => void finish(false)} className="absolute right-3 top-3 text-[var(--tx-muted)]"><X size={14} /></button>
    <p className="flex items-center gap-2 pr-5 font-bold"><Mail size={15} className="text-[var(--tx-accent)]" /> Dicas e novidades por e-mail</p>
    <label className="mt-3 flex cursor-pointer items-start gap-2 text-xs leading-5">
      <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[var(--tx-accent)]" />
      <span>Quero receber dicas e novidades do TubeX. Dá para cancelar a qualquer momento.</span>
    </label>
    <div className="mt-3 flex justify-end gap-2">
      <button type="button" onClick={() => void finish(false)} disabled={saving} className="tx-btn tx-btn-secondary">Agora não</button>
      <button type="button" onClick={() => void finish(true)} disabled={saving} className="tx-btn tx-btn-primary">{saving ? "Salvando…" : "Salvar"}</button>
    </div>
  </div>;
}
