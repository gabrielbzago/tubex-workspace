"use client";
import { useEffect, useState, type FormEvent } from "react";

// Pesquisa de desinstalação (08/12/2026). O Chrome abre esta página quando a
// pessoa remove a extensão (/api/extension/uninstall → /tchau?i=&v=).
// Página independente: não usa login, não depende do banco para abrir.
const REASONS: [string, string][] = [
  ["not_useful", "Não achei útil para o meu canal"],
  ["hard_to_use", "Difícil de usar ou confuso"],
  ["bugs", "Deu erro ou não funcionou"],
  ["slow", "Deixou o YouTube lento ou pesado"],
  ["price", "Achei caro / limites do plano Free"],
  ["other_tool", "Vou usar outra ferramenta"],
  ["temporary", "Só estou reinstalando / troca de PC"],
  ["other", "Outro motivo"],
];

const STORE_URL = "https://chromewebstore.google.com/detail/tubex-seo-analyzer-for-yo/lgddmmhnmkmkfhaodogcoecdecegemgk";

export default function TchauPage() {
  const [params, setParams] = useState<{ i: string; v: string }>({ i: "", v: "" });
  const [picked, setPicked] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "done" | "error">("idle");

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setParams({ i: q.get("i") || "", v: q.get("v") || "" });
  }, []);

  const toggle = (id: string) => setPicked(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id]);
  const canSend = (picked.length > 0 || comment.trim().length > 2) && state !== "sending";

  async function send(e: FormEvent) {
    e.preventDefault();
    if (!canSend) return;
    setState("sending");
    try {
      const r = await fetch("/api/extension/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "uninstall", reasons: picked, comment, email, installId: params.i, version: params.v, page: "tchau", website: (document.getElementById("tx-hp") as HTMLInputElement | null)?.value || "" }),
      });
      const j = await r.json().catch(() => ({}));
      setState(j?.ok ? "done" : "error");
    } catch {
      setState("error");
    }
  }

  return (
    <main className="tx-tchau">
      <style>{CSS}</style>
      <div className="tx-tchau-card">
        <div className="tx-tchau-brand"><span className="tx-tchau-logo">TX</span> TubeX</div>
        {state === "done" ? (
          <>
            <h1>Obrigado pela resposta!</h1>
            <p>Cada resposta vai direto para quem desenvolve o TubeX e ajuda a decidir o que melhorar primeiro.</p>
            <p>Se mudar de ideia, você pode instalar de novo a qualquer momento. Sua conta e seu plano continuam valendo.</p>
            <a className="tx-tchau-btn" href={STORE_URL} target="_blank" rel="noopener noreferrer">Reinstalar o TubeX</a>
          </>
        ) : (
          <form onSubmit={send}>
            <h1>Poxa, que pena ver você sair</h1>
            <p>O TubeX foi removido do seu navegador. Leva 10 segundos: o que fez você desinstalar?</p>
            <div className="tx-tchau-list" role="group" aria-label="Motivos">
              {REASONS.map(([id, label]) => (
                <label key={id} className={picked.includes(id) ? "is-on" : ""}>
                  <input type="checkbox" checked={picked.includes(id)} onChange={() => toggle(id)} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
            <label className="tx-tchau-field">
              <span>Quer contar mais? (opcional)</span>
              <textarea value={comment} onChange={e => setComment(e.target.value)} maxLength={2000} rows={4} placeholder="O que faltou, o que deu errado, o que faria você voltar…" />
            </label>
            <label className="tx-tchau-field">
              <span>Seu e-mail, se quiser resposta (opcional)</span>
              <input type="email" value={email} onChange={e => setEmail(e.target.value)} maxLength={200} placeholder="voce@email.com" />
            </label>
            <input id="tx-hp" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" className="tx-tchau-hp" />
            {state === "error" && <p className="tx-tchau-err">Não consegui enviar agora. Tente de novo em instantes.</p>}
            <div className="tx-tchau-actions">
              <button type="submit" className="tx-tchau-btn" disabled={!canSend}>{state === "sending" ? "Enviando…" : "Enviar resposta"}</button>
              <a className="tx-tchau-link" href={STORE_URL} target="_blank" rel="noopener noreferrer">Foi sem querer? Reinstalar</a>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}

const CSS = `
.tx-tchau{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:32px 16px;background:#0b0f14;color:#e9eef2;font-family:Inter,system-ui,Arial,sans-serif}
.tx-tchau-card{width:100%;max-width:560px;background:#121820;border:1px solid #243039;border-radius:20px;padding:28px;box-shadow:0 20px 60px rgba(0,0,0,.35)}
.tx-tchau-brand{display:flex;align-items:center;gap:8px;font-weight:800;color:#FACC15;margin-bottom:14px}
.tx-tchau-logo{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:8px;background:#FACC15;color:#111;font-size:12px;font-weight:900}
.tx-tchau h1{font-size:24px;line-height:1.25;margin:0 0 8px;font-weight:800}
.tx-tchau p{color:#a7b3bd;font-size:14px;line-height:1.55;margin:0 0 14px}
.tx-tchau-list{display:grid;gap:8px;margin:16px 0}
.tx-tchau-list label{display:flex;gap:10px;align-items:center;padding:11px 12px;border:1px solid #2b363e;border-radius:12px;cursor:pointer;font-size:14px;background:#171f25}
.tx-tchau-list label.is-on{border-color:#FACC15;background:rgba(250,204,21,.08)}
.tx-tchau-list input{accent-color:#FACC15;width:16px;height:16px}
.tx-tchau-field{display:grid;gap:6px;margin:12px 0;font-size:13px;color:#a7b3bd}
.tx-tchau-field textarea,.tx-tchau-field input{width:100%;box-sizing:border-box;border:1px solid #2b363e;border-radius:12px;background:#0f141a;color:#e9eef2;padding:10px 12px;font:inherit;font-size:14px}
.tx-tchau-hp{position:absolute;left:-9999px;width:1px;height:1px;opacity:0}
.tx-tchau-actions{display:flex;flex-wrap:wrap;gap:14px;align-items:center;margin-top:16px}
.tx-tchau-btn{display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:12px;background:#FACC15;color:#111;font-weight:800;padding:12px 18px;font-size:14px;cursor:pointer;text-decoration:none}
.tx-tchau-btn:disabled{opacity:.5;cursor:not-allowed}
.tx-tchau-link{color:#a7b3bd;font-size:13px}
.tx-tchau-err{color:#fca5a5 !important}
@media (prefers-color-scheme: light){
 .tx-tchau{background:#f4f6f8;color:#111827}.tx-tchau-card{background:#fff;border-color:#e5e7eb;box-shadow:0 20px 60px rgba(0,0,0,.08)}
 .tx-tchau p,.tx-tchau-field,.tx-tchau-link{color:#4b5563}.tx-tchau-list label{background:#f9fafb;border-color:#e5e7eb}
 .tx-tchau-list label.is-on{background:#fefce8;border-color:#eab308}.tx-tchau-brand{color:#a16207}
 .tx-tchau-field textarea,.tx-tchau-field input{background:#fff;border-color:#d1d5db;color:#111827}
}
`;
