"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { X, Zap, Sparkles, BarChart3, Download, Share, SquarePlus, MoreVertical, Check } from "lucide-react";

/**
 * [PWA 2026-12-08] App TubeX instalável (como o app do ChatGPT na tela inicial).
 * - Registra /sw.js (leve: não toca em /api nem em outros domínios, sem polling).
 * - Guarda o convite nativo de instalação do Chrome/Android (beforeinstallprompt).
 * - Mostra um painel elegante: botão "Instalar" no Android/desktop e o passo a passo
 *   "Adicionar à Tela de Início" no iPhone (o Safari não tem convite automático).
 * Abrir de qualquer lugar: window.dispatchEvent(new Event("tubex-install-app")).
 * O painel aparece sozinho só no celular, dentro do painel logado, depois de um tempo de uso,
 * e some por 14 dias quando a pessoa toca em "Agora não".
 */

type BIPEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };
type Platform = "android" | "ios" | "desktop" | "other";
type PwaState = { deferred: BIPEvent | null; standalone: boolean; installed: boolean; platform: Platform; ready: boolean };

export const INSTALL_EVENT = "tubex-install-app";
export const AUTO_EVENT = "tubex-pwa-auto";
const DISMISS_KEY = "tubex-pwa-dismissed-at";
const DISMISS_DAYS = 14;

let state: PwaState = { deferred: null, standalone: false, installed: false, platform: "other", ready: false };
const listeners = new Set<() => void>();
const emit = (patch: Partial<PwaState>) => { state = { ...state, ...patch }; listeners.forEach((l) => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const SERVER_STATE: PwaState = state;
export function usePwa() { return useSyncExternalStore(subscribe, () => state, () => SERVER_STATE); }

function detectPlatform(): Platform {
  const ua = navigator.userAgent || "";
  const iOS = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === "MacIntel" && (navigator as any).maxTouchPoints > 1);
  if (iOS) return "ios";
  if (/android/i.test(ua)) return "android";
  if (window.matchMedia("(pointer:fine)").matches) return "desktop";
  return "other";
}
function isStandalone() {
  try { return window.matchMedia("(display-mode: standalone)").matches || window.matchMedia("(display-mode: window-controls-overlay)").matches || (navigator as any).standalone === true; } catch { return false; }
}
/** Pode oferecer instalação? (convite nativo disponível, ou celular fora do app: no iPhone e em
 * navegadores Android sem convite nativo o painel mostra o passo a passo) */
export function canOfferInstall(s: PwaState) { return s.ready && !s.standalone && !s.installed && (!!s.deferred || s.platform === "ios" || s.platform === "android"); }

async function track(action: string, extra: Record<string, unknown> = {}) {
  try {
    const [{ supabase }, { recordWebProductEvent }] = await Promise.all([import("@/lib/supabase"), import("@/lib/tubex-client-analytics")]);
    const { data } = await supabase.auth.getSession();
    await recordWebProductEvent(data.session, "ui_action", "pwa", { action, platform: state.platform, ...extra });
  } catch {}
}

function dismissedRecently() {
  try { const at = Number(localStorage.getItem(DISMISS_KEY) || 0); return at > 0 && Date.now() - at < DISMISS_DAYS * 86400000; } catch { return false; }
}

export default function PwaInstall() {
  const pwa = usePwa();
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<"auto" | "manual">("manual");
  const [done, setDone] = useState(false);

  useEffect(() => {
    const standalone = isStandalone();
    document.documentElement.classList.toggle("tx-standalone", standalone);
    emit({ platform: detectPlatform(), standalone, ready: true });
    if (standalone) { try { if (!sessionStorage.getItem("tubex-pwa-open")) { sessionStorage.setItem("tubex-pwa-open", "1"); void track("pwa_opened"); } } catch {} }

    const onPrompt = (e: Event) => { e.preventDefault(); emit({ deferred: e as BIPEvent }); };
    const onInstalled = () => { emit({ installed: true, deferred: null }); setDone(true); void track("pwa_installed"); };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);

    // Service worker só em produção (no dev o cache atrapalharia o hot reload).
    if ("serviceWorker" in navigator && process.env.NODE_ENV === "production") {
      const register = () => navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
      if (document.readyState === "complete") register(); else window.addEventListener("load", register, { once: true });
    }

    const onManual = () => { setSource("manual"); setDone(false); setOpen(true); void track("pwa_sheet_opened", { source: "manual" }); };
    let autoTimer: number | undefined;
    const onAuto = () => {
      window.clearTimeout(autoTimer);
      // Espera a pessoa usar o painel um pouco (depois do splash e do destaque do TubeX AI).
      autoTimer = window.setTimeout(() => {
        const s = state;
        const mobile = window.matchMedia("(max-width:1023px)").matches;
        if (!mobile || !canOfferInstall(s) || dismissedRecently() || document.querySelector(".tx-ai-spot")) return;
        setSource("auto"); setDone(false); setOpen(true); void track("pwa_sheet_opened", { source: "auto" });
      }, 40000);
    };
    window.addEventListener(INSTALL_EVENT, onManual);
    window.addEventListener(AUTO_EVENT, onAuto);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
      window.removeEventListener(INSTALL_EVENT, onManual);
      window.removeEventListener(AUTO_EVENT, onAuto);
      window.clearTimeout(autoTimer);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  function close() {
    setOpen(false);
    if (!done) { try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch {} void track("pwa_sheet_dismissed", { source }); }
  }
  async function install() {
    const d = state.deferred;
    if (!d) return;
    try {
      await d.prompt();
      const choice = await d.userChoice;
      emit({ deferred: null });
      if (choice.outcome === "accepted") { setDone(true); void track("pwa_install_accepted", { source }); window.setTimeout(() => setOpen(false), 2200); }
      else void track("pwa_install_declined", { source });
    } catch {}
  }

  if (!open) return null;
  const mode: "native" | "ios" | "manual" = pwa.deferred ? "native" : pwa.platform === "ios" ? "ios" : "manual";
  const perks = [
    { icon: Zap, title: "Abre na hora", text: "Um toque e você está no seu canal, em tela cheia." },
    { icon: Sparkles, title: "TubeX AI no bolso", text: "Peça títulos, ideias e análises de qualquer lugar." },
    { icon: BarChart3, title: "Seu canal sempre à mão", text: "Inscritos, views e desempenho de cada vídeo." },
  ];
  return (
    <div className="tx-pwa-layer" role="dialog" aria-modal="true" aria-labelledby="tx-pwa-title">
      <button className="tx-pwa-scrim" aria-label="Fechar" onClick={close} />
      <section className={`tx-pwa-sheet ${done ? "is-done" : ""}`}>
        <span className="tx-pwa-grip" aria-hidden="true" />
        <button className="tx-pwa-close" onClick={close} aria-label="Fechar"><X size={18} /></button>
        {done ? (
          <div className="tx-pwa-done">
            <span className="tx-pwa-check"><Check size={28} /></span>
            <h2 id="tx-pwa-title">TubeX instalado!</h2>
            <p>Procure o ícone do TubeX na sua tela inicial. Ele abre direto no seu painel.</p>
          </div>
        ) : (
          <>
            <div className="tx-pwa-head">
              <img src="/pwa/icon-192.png" alt="" className="tx-pwa-icon" width={64} height={64} />
              <div className="min-w-0">
                <p className="tx-pwa-kicker">APP TUBEX · GRÁTIS</p>
                <h2 id="tx-pwa-title">Tenha o TubeX na <span className="tx-gold">tela inicial</span></h2>
                <p className="tx-pwa-sub">Funciona como um app, sem loja e quase sem ocupar espaço.</p>
              </div>
            </div>
            <ul className="tx-pwa-perks">
              {perks.map(({ icon: Icon, title, text }, i) => (
                <li key={title} style={{ animationDelay: `${120 + i * 70}ms` }}><span><Icon size={16} /></span><div><b>{title}</b><small>{text}</small></div></li>
              ))}
            </ul>
            {mode === "native" && (
              <button className="tx-btn tx-btn-gold tx-pwa-cta" onClick={install}><Download size={17} /> Instalar o app TubeX</button>
            )}
            {mode === "ios" && (
              <ol className="tx-pwa-steps">
                <li><i>1</i><span>Toque em <b>Compartilhar</b> <Share size={15} className="tx-pwa-inline" /> na barra do navegador</span></li>
                <li><i>2</i><span>Role e escolha <b>Adicionar à Tela de Início</b> <SquarePlus size={15} className="tx-pwa-inline" /></span></li>
                <li><i>3</i><span>Toque em <b>Adicionar</b>. Pronto, o TubeX vira um app.</span></li>
              </ol>
            )}
            {mode === "manual" && (
              <ol className="tx-pwa-steps">
                <li><i>1</i><span>Abra o menu do navegador <MoreVertical size={15} className="tx-pwa-inline" /></span></li>
                <li><i>2</i><span>Toque em <b>Instalar app</b> ou <b>Adicionar à tela inicial</b></span></li>
                <li><i>3</i><span>Confirme. O ícone do TubeX aparece junto dos seus apps.</span></li>
              </ol>
            )}
            <button className="tx-pwa-later" onClick={close}>Agora não</button>
            {mode === "ios" && <span className="tx-pwa-pointer" aria-hidden="true" />}
          </>
        )}
      </section>
    </div>
  );
}

/** Botão discreto "Instalar app" que só aparece quando dá para instalar. */
export function InstallAppButton({ className = "", label = "Instalar app", compact = false }: { className?: string; label?: string; compact?: boolean }) {
  const pwa = usePwa();
  if (!canOfferInstall(pwa)) return null;
  return (
    <button type="button" className={`tx-pwa-btn ${compact ? "is-compact" : ""} ${className}`} onClick={() => window.dispatchEvent(new Event(INSTALL_EVENT))}>
      <span className="tx-pwa-btn-icon"><Download size={compact ? 14 : 15} /></span>
      <span>{label}</span>
    </button>
  );
}
