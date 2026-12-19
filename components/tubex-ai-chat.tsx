"use client";

import { Fragment, type ClipboardEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { supabase } from "@/lib/supabase";
import { getGoogleAccessToken } from "@/lib/tubex-google-token-client";
import { authedFetch } from "@/lib/tubex-session";
import {
  ArrowUp, Plus, Sparkles, ImagePlus, LoaderCircle, Download,
  Eye, Users, Video, ChevronDown, PanelRightClose, PanelRightOpen,
  MessageSquare, MoreHorizontal, Paperclip, Search, ChartNoAxesCombined,
  Lightbulb, WandSparkles, Clock3, Check, X, RefreshCw, Copy, Square,
  ArrowDown, Trash2, Menu, Coins, Crown, ShieldCheck
} from "lucide-react";
import { AI_CREDIT_PACKS, AI_UPGRADE_PATH, formatBRL } from "@/lib/tubex-ai-packs";
import { compressImage, isSupportedImage, type CompressedImage } from "@/lib/tubex-image-compress";
import "./tubex-ai-credits.css";

type Message = { role: "user" | "assistant"; content: string; image?: string; kind?: "thumbnail" | "thumb-offer" };
type ChatSession = { id: string; title: string; updatedAt: number; messages: Message[] };
type Mode = "fast" | "deep";
type ChannelVideo = { id: string; title: string; thumbnail: string; publishedAt: string; views: number; likes: number; comments: number; tags?: string[]; description?: string };
type QuotaBucket = { used: number; limit: number; remaining: number; resetsAt: string };
type AIQuota = {
  plan: string; planLabel: string; used: number; limit: number; remaining?: number; planRemaining?: number; packBalance?: number; cost?: number;
  /** v20: "daily" = energia do dia + saldo do mês; ausente/"monthly" = modelo antigo. */
  model?: "daily" | "monthly"; daily?: QuotaBucket; monthly?: QuotaBucket; fairUseBlocked?: boolean;
};
type CreditPack = { id: string; name: string; credits: number; amountCents: number; highlight?: string };
type UpgradeOffer = { plan: string; label: string; credits: number; perDay?: number } | null;

function fmt(n: number) { return Number(n || 0).toLocaleString("pt-BR"); }
function fmtDay(iso?: string) {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit" });
}
/** "em 5h" / "em 40 min" até a energia do dia renovar. */
function untilReset(iso?: string) {
  if (!iso) return "";
  const minutes = Math.max(1, Math.round((new Date(iso).getTime() - Date.now()) / 60000));
  return minutes >= 60 ? `em ${Math.round(minutes / 60)}h` : `em ${minutes} min`;
}

function ThumbnailReferencePreview({ file, onRemove, disabled }: { file: CompressedImage; onRemove: () => void; disabled: boolean }) {
  return <span className="tx-ai-ref-thumb relative h-16 w-20 overflow-hidden rounded-lg border border-[var(--tx-border)] bg-black/20">
    <img src={file.dataUrl} alt={file.name} className="h-full w-full object-cover"/>
    <button type="button" onClick={onRemove} disabled={disabled} aria-label={`Remover ${file.name}`} className="absolute right-1 top-1 rounded-full bg-black/70 p-1 text-white"><X size={11}/></button>
  </span>;
}

/** Custo de cada ação, mostrado na loja para o assinante entender o consumo. */
const CREDIT_COST_TABLE: [string, string][] = [
  ["Pergunta rápida", "1"], ["Análise profunda", "3"], ["Títulos", "3"], ["Descrição", "1"], ["Roteiro", "5"],
  ["Imagem anexada (saldo do mês)", "+12"], ["Thumbnail além da cota do plano", "100"],
];
/** [plano, créditos por dia no chat, saldo do mês para thumbnails e imagens] */
const PLAN_ALLOWANCES: [string, number, string][] = [
  ["Free", 5, "100 de boas-vindas"], ["Start", 25, "300"], ["Pro", 60, "1.000"], ["Expert", 110, "2.500"],
];
const LEGACY_PLAN_ALLOWANCES: [string, number][] = [["Free", 150], ["Start", 600], ["Pro", 2000], ["Expert", 6000]];

/** Loja de créditos: pacotes avulsos + upgrade de plano. Usada inline (créditos esgotados) e no modal. */
function CreditStore({ quota, packs, upgrade, buying, onBuy, error, compact = false }: {
  quota: AIQuota | null; packs: CreditPack[]; upgrade: UpgradeOffer; buying: string; onBuy: (id: string) => void; error?: string; compact?: boolean;
}) {
  const planRemaining = quota ? quota.planRemaining ?? Math.max(0, quota.limit - quota.used) : 0;
  const isOwner = quota?.plan === "owner";
  const [selected, setSelected] = useState(() => packs.find(p => p.highlight === "Mais escolhido")?.id || packs[0]?.id || "");
  const chosen = packs.find(p => p.id === selected) || packs[0];
  const usedPct = quota && quota.limit ? Math.min(100, Math.round((quota.used / quota.limit) * 100)) : 0;
  const isDaily = quota?.model === "daily" && !!quota.daily && !!quota.monthly;
  const pct = (bucket?: QuotaBucket) => bucket && bucket.limit ? Math.max(0, Math.min(100, Math.round((bucket.remaining / bucket.limit) * 100))) : 0;
  return (
    <div className={`tx-credit-store ${compact ? "is-compact" : ""}`}>
      {quota && isDaily && (
        <div className="tx-credit-balance is-daily">
          <div>
            <small>{isOwner ? "Admin" : quota.planLabel} · hoje no chat</small>
            <b>{fmt(quota.daily!.remaining)}<span> de {fmt(quota.daily!.limit)}</span></b>
            <i className="tx-credit-meter" aria-hidden><span style={{ width: `${pct(quota.daily)}%` }}/></i>
            <em>renova à meia-noite · {untilReset(quota.daily!.resetsAt)}</em>
          </div>
          <div>
            <small>Saldo do mês</small>
            <b>{fmt(quota.monthly!.remaining)}<span> de {fmt(quota.monthly!.limit)}</span></b>
            <i className="tx-credit-meter is-month" aria-hidden><span style={{ width: `${pct(quota.monthly)}%` }}/></i>
            <em>imagens e thumbnails extras · renova {fmtDay(quota.monthly!.resetsAt)}</em>
          </div>
          <div><small>Créditos extras</small><b>{fmt(quota.packBalance || 0)}</b><em>não expiram · usados por último</em></div>
          {quota.fairUseBlocked && <p className="tx-credit-fair" role="status">Você chegou ao limite de uso justo do plano neste ciclo. A franquia volta em {fmtDay(quota.monthly!.resetsAt)}; créditos extras continuam funcionando.</p>}
        </div>
      )}
      {quota && !isDaily && (
        <div className="tx-credit-balance">
          <div>
            <small>{isOwner ? "Conta admin (owner)" : `Plano ${quota.planLabel}`} · mês</small>
            <b>{fmt(planRemaining)}<span> de {fmt(quota.limit)}</span></b>
            <i className="tx-credit-meter" aria-hidden><span style={{ width: `${100 - usedPct}%` }}/></i>
            <em>{isOwner ? "franquia interna de testes" : "renova todo dia 1"}</em>
          </div>
          <div><small>Créditos extras</small><b>{fmt(quota.packBalance || 0)}</b><em>não expiram · usados depois do plano</em></div>
        </div>
      )}
      <div className="tx-credit-packs" role="radiogroup" aria-label="Escolha um pacote de créditos">
        {packs.map(pack => {
          const isOn = chosen?.id === pack.id;
          return (
            <button key={pack.id} type="button" role="radio" aria-checked={isOn} onClick={() => setSelected(pack.id)} onDoubleClick={() => onBuy(pack.id)} disabled={!!buying} className={`tx-credit-pack ${pack.highlight ? "is-featured" : ""} ${isOn ? "is-selected" : ""}`}>
              {pack.highlight && <span className="tx-credit-badge">{pack.highlight}</span>}
              <span className="tx-credit-check" aria-hidden>{isOn && <Check size={12}/>}</span>
              <span className="tx-credit-pack-icon"><Coins size={16}/></span>
              <span className="tx-credit-pack-body">
                <b>{fmt(pack.credits)} créditos</b>
                <small>{pack.name} · ≈ {fmt(pack.credits)} perguntas ou {fmt(Math.floor(pack.credits / 100))} thumbnail{pack.credits >= 200 ? "s" : ""}</small>
              </span>
              <span className="tx-credit-price">{formatBRL(pack.amountCents)}</span>
            </button>
          );
        })}
      </div>
      {chosen && (
        <button type="button" className="tx-credit-pay" onClick={() => onBuy(chosen.id)} disabled={!!buying}>
          {buying ? <><LoaderCircle size={16} className="animate-spin"/> Abrindo pagamento seguro…</> : <><ShieldCheck size={16}/> Comprar {fmt(chosen.credits)} créditos por {formatBRL(chosen.amountCents)}</>}
        </button>
      )}
      {error && <p className="tx-credit-error" role="alert">{error}</p>}
      {upgrade && (
        <a href="/plans" className="tx-credit-upgrade">
          <span className="tx-credit-pack-icon is-gold"><Crown size={16}/></span>
          <span className="min-w-0 flex-1"><b>Melhor custo: plano {upgrade.label}</b><small>{isDaily && upgrade.perDay ? `${fmt(upgrade.perDay)} créditos por dia no chat + ${fmt(upgrade.credits)} no mês, mais todos os recursos do TubeX` : `${fmt(upgrade.credits)} créditos todo mês, mais todos os recursos do TubeX`}</small></span>
          <ArrowUp size={14} className="rotate-45"/>
        </a>
      )}
      {!compact && (
        <details className="tx-credit-howto">
          <summary>Como os créditos funcionam</summary>
          <div className="tx-credit-howto-grid">
            <div><p>Custo por ação</p><ul>{CREDIT_COST_TABLE.map(([label, cost]) => <li key={label}><span>{label}</span><b>{cost}</b></li>)}</ul></div>
            {isDaily
              ? <div><p>Créditos por plano (dia · mês)</p><ul>{PLAN_ALLOWANCES.map(([label, perDay, month]) => <li key={label} className={quota?.planLabel === label ? "is-current" : ""}><span>{label}</span><b>{perDay}/dia · {month}</b></li>)}</ul></div>
              : <div><p>Créditos por plano (mês)</p><ul>{LEGACY_PLAN_ALLOWANCES.map(([label, credits]) => <li key={label} className={quota?.planLabel === label ? "is-current" : ""}><span>{label}</span><b>{fmt(credits)}</b></li>)}</ul></div>}
          </div>
          <small>{isDaily ? "O chat usa primeiro os créditos de hoje (renovam à meia-noite e não acumulam), depois o saldo do mês e por último os extras. Thumbnails e imagens usam o saldo do mês. " : ""}Se a IA falhar ou você cancelar antes da resposta começar, os créditos voltam automaticamente.</small>
        </details>
      )}
      <p className="tx-credit-note"><ShieldCheck size={13}/> Pagamento único pela Stripe (cartão ou Pix). Sem assinatura nova. Os créditos entram assim que o pagamento é confirmado.</p>
    </div>
  );
}

/** Pedido de capa digitado no chat: mostra o atalho para gerar a imagem (o chat só devolve texto). */
const THUMB_REQUEST = /\b(thumb(?:nail)?s?|miniaturas?|capas?)\b/i;
/** Pedido para CRIAR/REFAZER uma capa (2026-12-18): vai direto para a geração da imagem pronta,
 *  em vez de virar um briefing em texto. Perguntas ("como melhorar...?") seguem para o chat. */
const THUMB_WORD = /\b(thumb(?:nail)?s?|miniaturas?|capas?)\b/i;
const THUMB_VERB = /\b(cri(?:a|e|ar|ando)|ger(?:a|e|ar|ando)|fa(?:z|ç|c)(?:a|er)?|faz|mont(?:a|e|ar)|refa(?:z|ça|ca|zer)|desenh(?:a|e|ar)|corrij(?:a|o)|corrig(?:e|ir)|arrum(?:a|e|ar)|melhor(?:a|e)|quero|preciso|nova|novas|outra)\b/i;
function isThumbnailCreateRequest(text: string) {
  const t = text.trim();
  if (!THUMB_WORD.test(t) || !THUMB_VERB.test(t)) return false;
  // Pergunta de dúvida ("como...", "por que...", "o que acha...") continua no chat em texto.
  if (/^(como|por ?que|porque|qual|quais|o que|oque|quando|onde|vale a pena|dicas?|analis|avali|compar)/i.test(t)) return false;
  if (/\b(só|apenas|somente) (ideias?|texto|briefing|dicas?)\b/i.test(t)) return false;
  if (/\b(por ?que|porque|entender|expli\w*|anali\w*|avali\w*|compar\w*|dicas?|feedback|opini\w*)\b/i.test(t)) return false;
  return true;
}
const THUMB_TEXT_ONLY = "Me dê só ideias em texto (sem gerar imagem): ";

const STORAGE_KEY = "tubex-ai-conversations-v2";
const starters = [
  { icon: ChartNoAxesCombined, title: "Analise meu canal", text: "Faça um diagnóstico do meu canal com os dados disponíveis. Identifique oportunidades e prioridades." },
  { icon: Lightbulb, title: "Encontre ideias", text: "Sugira ideias de vídeos alinhadas ao meu canal e explique por que podem funcionar." },
  { icon: Search, title: "Entenda meu desempenho", text: "Analise meus vídeos recentes e identifique padrões nos que tiveram melhor desempenho." },
  { icon: ImagePlus, title: "Crie uma thumbnail", text: "Quero criar uma thumbnail para um vídeo." },
];

const welcome: Message = {
  role: "assistant",
  content: "Sou o TubeX AI, seu copiloto de crescimento no YouTube. Posso ajudar a interpretar os dados do canal, encontrar oportunidades, planejar conteúdos e desenvolver thumbnails. O que você quer trabalhar hoje?"
};

function makeId() { return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }

function renderInlineMarkdown(text: string): ReactNode[] {
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\*[^*\s][^*]*\*)/g;
  const parts = text.split(pattern).filter(Boolean);
  return parts.map((part, index) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (link) {
      return <a key={index} href={link[2]} target="_blank" rel="noreferrer noopener">{link[1]}</a>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("*") && part.endsWith("*")) {
      return <em key={index}>{part.slice(1, -1)}</em>;
    }
    return <Fragment key={index}>{part}</Fragment>;
  });
}

function splitMarkdownTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim());
}

function isMarkdownTableDivider(line: string): boolean {
  const cells = splitMarkdownTableRow(line);
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell.replace(/\s/g, "")));
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="tx-ai-code">
      <div className="tx-ai-code-head"><span>{lang || "código"}</span><button type="button" onClick={() => { void navigator.clipboard?.writeText(code); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? <Check size={12}/> : <Copy size={12}/>}{copied ? "Copiado" : "Copiar"}</button></div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

// Ritmo da digitação: ~190 caracteres/s (parecido com ChatGPT/Claude) e
// no máximo 9s no total — respostas longas aceleram para não fazer esperar.
const TYPE_BASE_CPS = 190;
const TYPE_MAX_MS = 9000;

// Avança o corte até o fim da palavra; em tabelas Markdown revela a linha
// inteira (e o divisor junto do cabeçalho) para a tabela nunca "quebrar".
// Durante a digitação, esconde um "**" ainda sem par para não piscar asteriscos.
function hidePartialMarkdown(text: string): string {
  const bold = text.split("**").length - 1;
  return bold % 2 === 1 ? text.slice(0, text.lastIndexOf("**")) + text.slice(text.lastIndexOf("**") + 2) : text;
}

/** Texto chegando ao vivo: esconde a linha de tabela ainda incompleta e "**" sem par. */
function liveMarkdown(text: string): string {
  let view = text;
  const lastBreak = view.lastIndexOf("\n");
  const lastLine = view.slice(lastBreak + 1).trim();
  if (lastLine.startsWith("|")) view = view.slice(0, Math.max(0, lastBreak));
  // Bloco de código aberto: fecha provisoriamente para não virar texto corrido.
  if ((view.match(/^```/gm) || []).length % 2 === 1) view += "\n```";
  return hidePartialMarkdown(view);
}

const PHASE_LABEL: Record<string, string> = {
  thinking: "Pensando…",
  channel: "Lendo os dados do seu canal…",
  videos: "Analisando os vídeos anexados…",
  search: "Consultando buscas reais do YouTube…",
  reasoning: "Raciocinando sobre a melhor resposta…",
  writing: "Escrevendo…",
};

function snapRevealCut(text: string, pos: number): number {
  let next = Math.min(text.length, pos);
  while (next < text.length && !/\s/.test(text[next])) next++;
  const lineStart = next > 0 ? text.lastIndexOf("\n", next - 1) + 1 : 0;
  const lineEndIdx = text.indexOf("\n", lineStart);
  const lineEnd = lineEndIdx === -1 ? text.length : lineEndIdx;
  const line = text.slice(lineStart, lineEnd).trim();
  if (line.includes("|")) {
    const nextLineEndIdx = lineEnd < text.length ? text.indexOf("\n", lineEnd + 1) : -1;
    const nextLineEnd = nextLineEndIdx === -1 ? text.length : nextLineEndIdx;
    const nextLine = lineEnd < text.length ? text.slice(lineEnd + 1, nextLineEnd).trim() : "";
    if (line.startsWith("|") || isMarkdownTableDivider(nextLine)) {
      next = lineEnd;
      if (nextLine && isMarkdownTableDivider(nextLine)) next = nextLineEnd;
    }
  }
  return next;
}

function AssistantMessage({ content }: { content: string }) {
  const lines = content.replace(/\r/g, "").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) { i++; continue; }

    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) { code.push(lines[i]); i++; }
      i++;
      blocks.push(<CodeBlock key={key++} lang={lang} code={code.join("\n")} />);
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(line)) { blocks.push(<hr className="tx-ai-md-hr" key={key++} />); i++; continue; }

    // GitHub-flavored Markdown table
    if (line.includes("|") && i + 1 < lines.length && isMarkdownTableDivider(lines[i + 1].trim())) {
      const headers = splitMarkdownTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes("|") && lines[i].trim()) {
        rows.push(splitMarkdownTableRow(lines[i]));
        i++;
      }
      blocks.push(
        <div className="tx-ai-table-wrap" key={key++}>
          <table className="tx-ai-markdown-table">
            <thead><tr>{headers.map((cell, idx) => <th key={idx}>{renderInlineMarkdown(cell)}</th>)}</tr></thead>
            <tbody>{rows.map((row, rowIdx) => <tr key={rowIdx}>{headers.map((_, cellIdx) => <td key={cellIdx}>{renderInlineMarkdown(row[cellIdx] || "")}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      const Tag = (level === 1 ? "h3" : level === 2 ? "h4" : "h5") as "h3" | "h4" | "h5";
      blocks.push(<Tag className="tx-ai-md-heading" key={key++}>{renderInlineMarkdown(heading[2])}</Tag>);
      i++;
      continue;
    }

    if (/^[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•]\s+/, "").trim());
        i++;
      }
      blocks.push(<ul className="tx-ai-md-list" key={key++}>{items.map((item, idx) => <li key={idx}>{renderInlineMarkdown(item)}</li>)}</ul>);
      continue;
    }

    if (/^\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, "").trim());
        i++;
      }
      blocks.push(<ol className="tx-ai-md-list" key={key++}>{items.map((item, idx) => <li key={idx}>{renderInlineMarkdown(item)}</li>)}</ol>);
      continue;
    }

    if (line.startsWith(">")) {
      const quote: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quote.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(<blockquote className="tx-ai-md-quote" key={key++}>{quote.map((part, idx) => <p key={idx}>{renderInlineMarkdown(part)}</p>)}</blockquote>);
      continue;
    }

    const paragraph = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !lines[i].trim().startsWith("```") && !/^(#{1,3})\s+/.test(lines[i].trim()) &&
      !/^[-*•]\s+/.test(lines[i].trim()) && !/^\d+[.)]\s+/.test(lines[i].trim()) &&
      !(lines[i].trim().includes("|") && i + 1 < lines.length && isMarkdownTableDivider(lines[i + 1].trim()))) {
      paragraph.push(lines[i].trim());
      i++;
    }
    blocks.push(<p className="tx-ai-md-paragraph" key={key++}>{renderInlineMarkdown(paragraph.join(" "))}</p>);
  }

  return <div className="tx-ai-markdown">{blocks}</div>;
}

export default function TubeXAIChat() {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeId, setActiveId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [thumbnailMode, setThumbnailMode] = useState(false);
  const [thumbnailPrompt, setThumbnailPrompt] = useState("");
  const [thumbnailFiles, setThumbnailFiles] = useState<CompressedImage[]>([]);
  /** Vídeos do canal cuja capa atual vai como referência (o servidor busca a imagem no YouTube). */
  const [thumbVideoRefs, setThumbVideoRefs] = useState<ChannelVideo[]>([]);
  /** Cota de thumbnails do plano, somando site e extensão (vem do servidor). */
  const [thumbInfo, setThumbInfo] = useState<{ usedToday: number; usedMonth: number; perDay: number; perMonth: number; unlimited?: boolean } | null>(null);
  useEffect(() => {
    if (!thumbnailMode) return;
    let cancelled = false;
    authedFetch("/api/ai/thumbnail", { method: "GET" }).then(r => r.ok ? r.json() : null).then(data => { if (!cancelled && data?.thumbs) setThumbInfo(data.thumbs); }).catch(() => {});
    return () => { cancelled = true; };
  }, [thumbnailMode]);
  const thumbIncluded = !!thumbInfo && (!!thumbInfo.unlimited || (thumbInfo.usedToday < thumbInfo.perDay && (thumbInfo.perMonth <= 0 || thumbInfo.usedMonth < thumbInfo.perMonth)));
  const [preparingRefs, setPreparingRefs] = useState(false);
  const [imageElapsed, setImageElapsed] = useState(0);
  // Streaming: mensagem que está chegando agora, fase ("lendo canal", "escrevendo"…) e fila.
  const [live, setLive] = useState<{ sessionId: string; index: number } | null>(null);
  const [phase, setPhase] = useState("");
  const [queueWait, setQueueWait] = useState(0);
  const [storeError, setStoreError] = useState("");
  const [error, setError] = useState("");
  const [upgradeRequired, setUpgradeRequired] = useState(false);
  const [channelContext, setChannelContext] = useState<any>(null);
  const [videoPickerOpen, setVideoPickerOpen] = useState(false);
  const [videoQuery, setVideoQuery] = useState("");
  const [videoLibrary, setVideoLibrary] = useState<ChannelVideo[]>([]);
  const [videoLibraryLoadedFor, setVideoLibraryLoadedFor] = useState("");
  const [videoLoading, setVideoLoading] = useState(false);
  const [videoLoadError, setVideoLoadError] = useState("");
  const [selectedVideos, setSelectedVideos] = useState<ChannelVideo[]>([]);
  const [visibleVideoCount, setVisibleVideoCount] = useState(40);
  const [mode, setMode] = useState<Mode>("fast");
  const [modeOpen, setModeOpen] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [quota, setQuota] = useState<AIQuota | null>(null);
  const [packs, setPacks] = useState<CreditPack[]>(() => AI_CREDIT_PACKS.map(({ envPriceKey, ...pack }) => pack));
  const [upgrade, setUpgrade] = useState<UpgradeOffer>(null);
  const [storeOpen, setStoreOpen] = useState(false);
  const [buying, setBuying] = useState("");
  const [creditNotice, setCreditNotice] = useState<"" | "success" | "canceled">("");
  // Efeito de digitação: a resposta chega inteira e é revelada aos poucos, como num chat de IA real.
  const [typing, setTyping] = useState<{ sessionId: string; index: number; shown: number } | null>(null);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const attachmentRef = useRef<HTMLInputElement>(null);
  const thumbnailAttachmentRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const stickRef = useRef(true);
  const prefillRef = useRef<string | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) as ChatSession[] : [];
      if (parsed.length) { setSessions(parsed); setActiveId(parsed[0].id); }
      else {
        const initial = { id: makeId(), title: "Nova conversa", updatedAt: Date.now(), messages: [welcome] };
        setSessions([initial]); setActiveId(initial.id);
      }
    } catch {
      const initial = { id: makeId(), title: "Nova conversa", updatedAt: Date.now(), messages: [welcome] };
      setSessions([initial]); setActiveId(initial.id);
    }
    if (window.matchMedia?.("(min-width: 1500px)").matches) setShowContext(true);
    try { const pre = sessionStorage.getItem("tubex-ai-prefill"); if (pre) { prefillRef.current = pre; sessionStorage.removeItem("tubex-ai-prefill"); } } catch {}
    const load = () => {
      try { const raw = localStorage.getItem("tubex-ai-channel-context"); setChannelContext(raw ? JSON.parse(raw) : null); }
      catch { setChannelContext(null); }
    };
    load();
    const loadQuota = async () => {
      try {
        const { data } = await supabase.auth.getSession();
        const token = data.session?.access_token;
        const response = await fetch("/api/ai/chat", { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: "no-store" });
        if (!response.ok) return;
        const payload = await response.json();
        setQuota(payload);
        if (Array.isArray(payload.packs) && payload.packs.length) setPacks(payload.packs);
        setUpgrade(payload.upgrade ?? AI_UPGRADE_PATH[payload.plan] ?? null);
      } catch {}
    };
    void loadQuota();
    // Volta do pagamento na Stripe: o webhook pode levar alguns segundos, então consulta de novo.
    try {
      const params = new URLSearchParams(window.location.search);
      const credits = params.get("credits");
      if (credits === "success" || credits === "canceled") {
        setCreditNotice(credits);
        if (credits === "success") [2500, 6000, 12000].forEach(ms => window.setTimeout(() => void loadQuota(), ms));
        ["credits", "session_id", "tab"].forEach(key => params.delete(key));
        const query = params.toString();
        window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
      }
    } catch {}
    window.addEventListener("tubex-channel-context", load); window.addEventListener("storage", load);
    return () => { window.removeEventListener("tubex-channel-context", load); window.removeEventListener("storage", load); };
  }, []);

  useEffect(() => {
    if (!sessions.length) return;
    const list = sessions.slice(0, 30);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); return; } catch {}
    // Sem espaço (thumbnails são pesadas): mantém só as 4 imagens mais recentes.
    let kept = 0;
    const lighter = list.map(session => ({ ...session, messages: session.messages.map(m => {
      if (!m.image) return m;
      kept += 1;
      return kept <= 4 ? m : { ...m, image: undefined, content: `${m.content}\n\n_(Imagem antiga removida do histórico para liberar espaço.)_` };
    }) }));
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(lighter)); return; } catch {}
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list.map(session => ({ ...session, messages: session.messages.map(({ image, ...m }) => m) })))); } catch {}
  }, [sessions]);

  useEffect(() => {
    setVideoLibrary([]);
    setVideoLibraryLoadedFor("");
    setSelectedVideos([]);
    setVideoQuery("");
    setVisibleVideoCount(40);
  }, [channelContext?.channelId]);

  const active = sessions.find(s => s.id === activeId) || sessions[0];
  const messages = active?.messages || [welcome];
  const isFresh = messages.length <= 1;

  // Pedido vindo de outra tela (ex.: "Analisar com IA" no Início): abre uma conversa nova e envia.
  useEffect(() => {
    if (!prefillRef.current || !active) return;
    if (!isFresh) { newChat(); return; }
    const text = prefillRef.current; prefillRef.current = null;
    void send(text);
  }, [active?.id, isFresh]); // eslint-disable-line react-hooks/exhaustive-deps

  // Revela a resposta no ritmo do ChatGPT/Claude: palavra por palavra, com
  // velocidade base confortável e aceleração automática em respostas longas
  // (o total nunca passa de TYPE_MAX_MS). Linhas de tabela aparecem inteiras.
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const typingKey = typing ? `${typing.sessionId}:${typing.index}` : "";
  useEffect(() => {
    if (!typing) return;
    const { sessionId, index } = typing;
    const target = sessionsRef.current.find(s => s.id === sessionId)?.messages[index]?.content || "";
    const reduceMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!target || reduceMotion) { setTyping(null); return; }
    const cps = Math.max(TYPE_BASE_CPS, target.length / (TYPE_MAX_MS / 1000));
    let raf = 0; let budget = 0; let last = performance.now(); let lastPaint = 0; let shown = 0;
    const tick = (now: number) => {
      budget += Math.min(now - last, 100) * cps / 1000; last = now;
      let next = shown;
      while (budget > 0 && next < target.length) {
        const cut = snapRevealCut(target, next + 1);
        budget -= cut - next;
        // Pequena pausa natural no fim de parágrafos.
        if (target[cut] === "\n" && target[cut + 1] === "\n") budget -= cps * 0.12;
        next = cut;
      }
      if (next !== shown && (now - lastPaint >= 32 || next >= target.length)) {
        shown = next; lastPaint = now;
        setTyping(t => (t && t.sessionId === sessionId && t.index === index ? { ...t, shown } : t));
      }
      if (shown >= target.length) { setTyping(t => (t && t.sessionId === sessionId && t.index === index ? null : t)); return; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [typingKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Rolagem inteligente: acompanha a resposta só se o usuário estiver no fim da conversa.
  const scrollToBottom = useCallback((smooth = true) => {
    const el = scrollRef.current; if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);
  useLayoutEffect(() => { if (stickRef.current && (!isFresh || busy)) scrollToBottom(false); }, [messages, busy, imageBusy, typing?.shown, error, isFresh, scrollToBottom]);
  useEffect(() => { stickRef.current = true; setAtBottom(true); requestAnimationFrame(() => { if (isFresh) scrollRef.current?.scrollTo({ top: 0 }); else scrollToBottom(false); }); }, [activeId, scrollToBottom]); // eslint-disable-line react-hooks/exhaustive-deps
  function onThreadScroll() {
    const el = scrollRef.current; if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stickRef.current = near; setAtBottom(near);
  }

  // Campo de texto cresce com o conteúdo, como no ChatGPT/Claude.
  useLayoutEffect(() => {
    const el = textareaRef.current; if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [prompt]);

  function updateMessages(next: Message[], sessionId = activeId) {
    setSessions(current => current.map(s => s.id === sessionId ? {
      ...s, messages: next, updatedAt: Date.now(),
      title: s.title === "Nova conversa" && next.find(m => m.role === "user") ? next.find(m => m.role === "user")!.content.slice(0, 42) : s.title
    } : s).sort((a,b) => b.updatedAt-a.updatedAt));
  }

  function newChat() {
    if (busy) stop();
    const session = { id: makeId(), title: "Nova conversa", updatedAt: Date.now(), messages: [welcome] };
    setSessions(current => [session, ...current]); setActiveId(session.id); setError(""); setPrompt(""); setHistoryOpen(false); setTyping(null);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function deleteChat(id: string) {
    setSessions(current => {
      const rest = current.filter(s => s.id !== id);
      if (!rest.length) {
        const session = { id: makeId(), title: "Nova conversa", updatedAt: Date.now(), messages: [welcome] };
        setActiveId(session.id); return [session];
      }
      if (id === activeId) setActiveId(rest[0].id);
      return rest;
    });
  }

  function stop() {
    abortRef.current?.abort(); abortRef.current = null;
    setTyping(null); setBusy(false); setLive(null); setPhase(""); setQueueWait(0);
  }

  /** Pedido de capa digitado no chat: abre a geração da imagem pronta já preenchida, sem gastar nada. */
  function openThumbnailFromChat(value: string, imageFiles: File[], base: Message[]) {
    if (!active) return;
    const videos = selectedVideos.slice(0, Math.max(0, 3 - imageFiles.length));
    const fileNames = imageFiles.map(file => file.name).join(", ");
    const refsNote = videos.length
      ? ` Usei a capa atual de ${videos.length === 1 ? `"${videos[0].title.slice(0, 60)}"` : `${videos.length} vídeos escolhidos`} como base.`
      : imageFiles.length ? " Suas imagens anexadas foram como referência." : "";
    updateMessages([...base,
      { role: "user", content: `${value}${fileNames ? `\n📎 ${fileNames}` : ""}` },
      { role: "assistant", kind: "thumb-offer", content: `Vou criar a **imagem pronta** da sua thumbnail aqui mesmo no TubeX.${refsNote} Confira o pedido no painel logo abaixo e clique em **Gerar thumbnail**: o botão já mostra se ela está **incluída no seu plano** ou se custa créditos, antes de gerar.\n\nA imagem fica pronta para baixar e enviar no YouTube Studio.` },
    ], active.id);
    setPrompt(""); setAttachments([]); setError("");
    setThumbnailPrompt(value.slice(0, 1800)); setThumbnailFiles([]); setThumbVideoRefs(videos); setThumbnailMode(true);
    if (imageFiles.length) void addThumbnailReferences(imageFiles);
  }

  async function send(text = prompt, base: Message[] = messages, retryCount = 0, queued?: { files: File[] }) {
    const queuedFiles = queued?.files ?? attachments;
    const value = text.trim(); if ((!value && !queuedFiles.length) || (busy && !queued) || !active) return;
    if (queuedFiles.length > 3) { setError("Anexe até 3 arquivos por mensagem."); return; }
    if (!queued && !imageBusy && isThumbnailCreateRequest(value) && queuedFiles.every(file => file.type.startsWith("image/") || isSupportedImage(file))) {
      openThumbnailFromChat(value, queuedFiles, base);
      return;
    }
    const sessionId = active.id;
    const fileNames = queuedFiles.map(file => file.name).join(", ");
    const next: Message[] = queued ? base : [...base, { role: "user", content: `${value}${fileNames ? `${value ? "\n" : ""}📎 ${fileNames}` : ""}` }];
    if (!queued) { updateMessages(next, sessionId); setPrompt(""); setAttachments([]); }
    setBusy(true); setError(""); setUpgradeRequired(false); setTyping(null); setPhase("thinking"); setQueueWait(0);
    stickRef.current = true;
    const controller = new AbortController(); abortRef.current = controller;
    const assistantSlot = next.length;
    let assistantIndex = -1;
    let received = "";
    let flushRaf = 0;
    const flush = () => {
      flushRaf = 0;
      const content = received;
      if (assistantIndex < 0) { assistantIndex = assistantSlot; setLive({ sessionId, index: assistantSlot }); }
      setSessions(current => current.map(s => {
        if (s.id !== sessionId) return s;
        const msgs = s.messages.slice(0, assistantSlot);
        msgs.push({ role: "assistant", content });
        return { ...s, messages: msgs, updatedAt: Date.now() };
      }));
    };
    const scheduleFlush = () => { if (!flushRaf) flushRaf = requestAnimationFrame(flush); };
    try {
      // Token do Google renovado: o servidor lê o YouTube Analytics do vídeo anexado e do canal.
      // Sem token do Google o chat segue normalmente (nunca manda para o login por isso).
      let googleToken = "";
      try { googleToken = await getGoogleAccessToken(); } catch {}
      // Imagens são reduzidas no navegador (prints de 5–10 MB viram ~500 KB).
      const files = await Promise.all(queuedFiles.map(async file => {
        if (file.type.startsWith("image/") || isSupportedImage(file)) {
          const image = await compressImage(file, { maxSide: 1600, maxBytes: 700_000 });
          return { name: file.name, type: image.type, data: image.dataUrl };
        }
        if (file.size > 2 * 1024 * 1024) throw new Error(`${file.name} passa de 2 MB. Envie um trecho menor do documento.`);
        return { name: file.name, type: file.type || "text/plain", text: (await file.text()).slice(0, 40000) };
      }));
      // authedFetch renova a sessão do site em silêncio se o token tiver vencido.
      const response = await authedFetch("/api/ai/chat", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", ...(googleToken ? { "X-Google-Token": googleToken } : {}) },
        // Só texto vai no histórico (imagens geradas ficam no navegador).
        body: JSON.stringify({ messages: next.slice(-12).map(({ role, content }) => ({ role, content })), channelContext, selectedVideos, mode, attachments: files }),
      });
      const contentType = response.headers.get("content-type") || "";
      let failure: { error?: string; code?: string; retryAfterSeconds?: number; upgradeRequired?: boolean } | null = null;
      if (contentType.includes("ndjson") && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { value: chunk, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(chunk, { stream: true });
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1);
            if (!line) continue;
            let event: any; try { event = JSON.parse(line); } catch { continue; }
            if (event.t === "s") setPhase(String(event.v || "thinking"));
            else if (event.t === "d") { received += String(event.v || ""); setPhase("writing"); scheduleFlush(); }
            else if (event.t === "replace") { received = String(event.v || ""); scheduleFlush(); }
            else if (event.t === "done") { if (event.quota) setQuota(event.quota); }
            else if (event.t === "error") { if (event.quota) setQuota(event.quota); failure = event; }
          }
        }
        if (flushRaf) { cancelAnimationFrame(flushRaf); flush(); }
        if (!failure && !received.trim()) failure = { error: "A conexão caiu antes da resposta chegar. Seus créditos foram devolvidos; tente novamente.", code: "AI_EMPTY" };
      } else {
        const payload = await response.json().catch(() => ({}));
        if (payload.quota) setQuota(payload.quota);
        if (!response.ok) failure = { ...payload, error: payload.error || `Não foi possível responder (${response.status}).` };
        else if (payload.answer) {
          updateMessages([...next, { role: "assistant", content: payload.answer }], sessionId);
          setTyping({ sessionId, index: next.length, shown: 0 });
        }
      }
      if (failure) {
        // Remove a bolha vazia, se a resposta nem começou.
        if (assistantIndex >= 0 && !received.trim()) updateMessages(next, sessionId);
        const wait = Number(failure.retryAfterSeconds || 0);
        const busyCode = failure.code === "AI_CAPACITY_BUSY" || failure.code === "GROQ_RATE_LIMIT";
        if (busyCode && !controller.signal.aborted) {
          // Espera sem limite fixo: durante picos, a conversa fica na fila até liberar.
          // O backoff progressivo evita que muitos usuários tentem juntos novamente.
          setPhase("queue");
          const retryBase = wait > 0
            ? Math.min(60, Math.max(2, wait))
            : Math.min(60, 4 * (2 ** Math.min(retryCount, 4)));
          const jitterMax = Math.min(12, Math.max(3, Math.round(retryBase * 0.2)));
          const waitSeconds = retryBase + Math.floor(Math.random() * (jitterMax + 1));
          for (let left = waitSeconds; left > 0; left--) {
            if (controller.signal.aborted) return;
            setQueueWait(left);
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
          if (controller.signal.aborted) return;
          abortRef.current = null;
          return void send(value, next, retryCount + 1, { files: queuedFiles });
        }
        setUpgradeRequired(Boolean(failure.upgradeRequired || failure.code === "AI_CREDITS_EXHAUSTED"));
        throw new Error(failure.error || "Não foi possível responder.");
      }
    } catch (e: any) {
      if (e?.name !== "AbortError") setError(e?.message || "Falha ao conversar com a IA.");
    }
    finally {
      if (abortRef.current === controller || abortRef.current === null) {
        setBusy(false); setLive(null); setPhase(""); setQueueWait(0); abortRef.current = null;
        requestAnimationFrame(() => textareaRef.current?.focus());
      }
    }
  }

  async function openVideoPicker() {
    setVideoPickerOpen(true);
    setVideoQuery("");
    setVideoLoadError("");
    setVisibleVideoCount(40);
    const channelId = String(channelContext?.channelId || "");
    if (!channelId) {
      setVideoLoadError("Conecte um canal no Feed para carregar seus vídeos.");
      return;
    }
    if (videoLibraryLoadedFor === channelId) return;
    setVideoLoading(true);
    try {
      // Token renovado automaticamente (o provider_token do Supabase vence em cerca de 1 hora).
      const token = await getGoogleAccessToken();
      if (!token) throw new Error("A autorização do YouTube expirou. Reconecte sua conta Google no Feed.");

      const yt = async (path: string) => {
        const response = await fetch("https://www.googleapis.com/youtube/v3/" + path, {
          headers: { Authorization: "Bearer " + token }, cache: "no-store",
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(payload?.error?.message || "Falha ao carregar vídeos do YouTube (" + response.status + ").");
        return payload;
      };

      const channelParams = new URLSearchParams({ part: "contentDetails", id: channelId });
      const channelData = await yt("channels?" + channelParams);
      const uploadsId = String(channelData?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads || "");
      if (!uploadsId) throw new Error("Não foi possível localizar a playlist de envios deste canal.");

      const playlistItems: any[] = [];
      let pageToken = "";
      for (let page = 0; page < 1000; page++) {
        const params = new URLSearchParams({ part: "snippet,contentDetails", playlistId: uploadsId, maxResults: "50" });
        if (pageToken) params.set("pageToken", pageToken);
        const result = await yt("playlistItems?" + params);
        playlistItems.push(...(result.items || []));
        pageToken = String(result.nextPageToken || "");
        if (!pageToken) break;
      }

      const ids = [...new Set(playlistItems.map(item => String(item.contentDetails?.videoId || "")).filter(Boolean))];
      const allVideos: ChannelVideo[] = [];
      for (let i = 0; i < ids.length; i += 50) {
        const params = new URLSearchParams({ part: "snippet,statistics", id: ids.slice(i, i + 50).join(",") });
        const result = await yt("videos?" + params);
        for (const item of result.items || []) {
          allVideos.push({
            id: String(item.id),
            title: String(item.snippet?.title || "Sem título"),
            thumbnail: String(item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || ""),
            publishedAt: String(item.snippet?.publishedAt || ""),
            views: Number(item.statistics?.viewCount || 0),
            likes: Number(item.statistics?.likeCount || 0),
            comments: Number(item.statistics?.commentCount || 0),
            // Tags e início da descrição deixam a IA avaliar o SEO atual do vídeo anexado.
            tags: Array.isArray(item.snippet?.tags) ? item.snippet.tags.slice(0, 30).map((t: unknown) => String(t)) : [],
            description: String(item.snippet?.description || "").slice(0, 400),
          });
        }
      }
      allVideos.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt));
      setVideoLibrary(allVideos);
      setVideoLibraryLoadedFor(channelId);
    } catch (e: any) {
      setVideoLoadError(e?.message || "Não foi possível carregar os vídeos deste canal.");
    } finally {
      setVideoLoading(false);
    }
  }

  function toggleSelectedVideo(video: ChannelVideo) {
    if (selectedVideos.some(item => item.id === video.id)) {
      setSelectedVideos(current => current.filter(item => item.id !== video.id));
      return;
    }
    if (selectedVideos.length >= 5) {
      setVideoLoadError("Selecione até 5 vídeos por pergunta para a análise manter o foco.");
      return;
    }
    setVideoLoadError("");
    setSelectedVideos(current => [...current, video]);
  }

  function regenerate() {
    const lastUser = [...messages].map((m, i) => ({ m, i })).reverse().find(x => x.m.role === "user");
    if (!lastUser || busy) return;
    void send(lastUser.m.content, messages.slice(0, lastUser.i));
  }

  function retry() {
    const last = messages[messages.length - 1];
    if (last?.role !== "user" || busy) return;
    setError("");
    void send(last.content, messages.slice(0, -1));
  }

  function copyMessage(content: string, index: number) {
    void navigator.clipboard?.writeText(content);
    setCopiedIndex(index); setTimeout(() => setCopiedIndex(null), 1500);
  }

  async function generateThumbnail(briefOverride?: string, refsOverride?: CompressedImage[]) {
    const brief = (briefOverride ?? thumbnailPrompt).trim();
    const refs = refsOverride ?? thumbnailFiles;
    const videoRefs = refsOverride ? [] : thumbVideoRefs.slice(0, Math.max(0, 3 - refs.length));
    if (brief.length < 5 || imageBusy || preparingRefs || !active) return;
    const sessionId = active.id;
    const refCount = refs.length + videoRefs.length;
    const refsLabel = refCount ? ` (${refCount} ${refCount === 1 ? "imagem" : "imagens"} de referência)` : "";
    const base = [...messages, { role: "user" as const, content: `Criar thumbnail: ${brief}${refsLabel}` }];
    updateMessages(base, sessionId);
    setThumbnailMode(false); setThumbnailPrompt(""); setThumbnailFiles([]); setThumbVideoRefs([]);
    setImageBusy(true); setImageElapsed(0); setError(""); setUpgradeRequired(false);
    stickRef.current = true;
    const startedAt = Date.now();
    const ticker = window.setInterval(() => setImageElapsed(Math.round((Date.now() - startedAt) / 1000)), 1000);
    const timeout = new AbortController();
    const timeoutId = window.setTimeout(() => timeout.abort(), 118_000);
    try {
      const response = await authedFetch("/api/ai/thumbnail", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: brief, channelContext, references: refs.map(ref => ({ name: ref.name, dataUrl: ref.dataUrl })), youtubeVideoIds: videoRefs.map(video => video.id) }),
        signal: timeout.signal,
      });
      const payload = await response.json().catch(() => ({}));
      if (payload.quota) setQuota(payload.quota);
      if (payload.thumbs) setThumbInfo(current => ({ ...(current || {}), ...payload.thumbs }));
      if (!response.ok) {
        setUpgradeRequired(Boolean(payload.upgradeRequired));
        throw new Error(payload.error || (response.status === 413
          ? "As imagens de referência ficaram grandes demais. Remova uma e tente de novo."
          : response.status === 504 ? "A geração passou do tempo limite. Tente de novo; nada foi cobrado." : `Não foi possível gerar a imagem (${response.status}).`));
      }
      updateMessages([...base, { role: "assistant", kind: "thumbnail", image: payload.image, content: `Pronto! Aqui está sua thumbnail para **${brief.length > 80 ? `${brief.slice(0, 80)}…` : brief}**. Salve a imagem ou peça uma variação.` }], sessionId);
    } catch (e: any) {
      // Devolve o pedido ao painel para tentar de novo sem redigitar.
      setThumbnailPrompt(brief); setThumbnailFiles(refs); setThumbVideoRefs(videoRefs); setThumbnailMode(true);
      setError(timeout.signal.aborted ? "A geração demorou mais que o esperado. Nada foi cobrado; tente novamente (seu pedido continua no painel)." : e?.message || "Falha ao gerar thumbnail.");
    }
    finally { window.clearTimeout(timeoutId); window.clearInterval(ticker); setImageBusy(false); }
  }

  async function addThumbnailReferences(files: File[]) {
    const room = 3 - thumbnailFiles.length - thumbVideoRefs.length;
    if (room <= 0) { setError("Use no máximo 3 imagens de referência."); return; }
    const images = files.filter(isSupportedImage);
    if (!images.length) { setError("Use imagens PNG, JPG ou WebP como referência."); return; }
    setPreparingRefs(true); setError("");
    const ready: CompressedImage[] = [];
    let message = images.length > room ? "Usei só as 3 primeiras imagens de referência." : "";
    for (const file of images.slice(0, room)) {
      try { ready.push(await compressImage(file, { maxSide: 1536, maxBytes: 800_000 })); }
      catch (e: any) { message = e?.message || `Não foi possível usar ${file.name}.`; }
    }
    setThumbnailFiles(current => [...current, ...ready].slice(0, 3));
    setPreparingRefs(false);
    if (message) setError(message);
  }

  function pasteThumbnailReferences(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = Array.from(event.clipboardData.items)
      .filter(item => item.kind === "file" && item.type.startsWith("image/"))
      .map(item => item.getAsFile()).filter((file): file is File => !!file);
    if (!pasted.length) return;
    event.preventDefault();
    void addThumbnailReferences(pasted);
  }

  function pasteChatImages(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = Array.from(event.clipboardData.items)
      .filter(item => item.kind === "file" && item.type.startsWith("image/"))
      .map(item => item.getAsFile()).filter((file): file is File => !!file)
      .map((file, index) => new File([file], `imagem-colada-${Date.now()}-${index}.${file.type.split("/")[1] || "png"}`, { type: file.type }));
    if (!pasted.length) return;
    event.preventDefault();
    // Imagens grandes são reduzidas automaticamente no envio.
    setAttachments(current => [...current, ...pasted].slice(0, 3));
    setError("");
  }

  useEffect(() => {
    if (!storeOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setStoreOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [storeOpen]);

  useEffect(() => {
    if (!videoPickerOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setVideoPickerOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [videoPickerOpen]);

  async function buyPack(packId: string) {
    if (buying) return;
    setBuying(packId); setStoreError("");
    try {
      const response = await authedFetch("/api/ai/credits/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pack: packId }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.url) throw new Error(payload.error || "Não foi possível abrir o pagamento.");
      window.location.href = payload.url;
    } catch (e: any) {
      // O erro aparece dentro da loja (antes a loja fechava e o erro ficava escondido).
      setStoreError(e?.message || "Não foi possível abrir o pagamento."); setBuying("");
    }
  }

  function downloadImage(dataUrl: string) {
    const link = document.createElement("a");
    link.href = dataUrl; link.download = `tubex-thumbnail-${Date.now()}.${dataUrl.startsWith("data:image/png") ? "png" : "jpg"}`;
    document.body.appendChild(link); link.click(); link.remove();
  }

  function thumbnailVariation(index: number) {
    const request = [...messages.slice(0, index)].reverse().find(m => m.role === "user" && m.content.startsWith("Criar thumbnail: "));
    const brief = request ? request.content.replace(/^Criar thumbnail: /, "").replace(/ \(\d+ image(m|ns) de referência\)$/, "") : "";
    setThumbnailPrompt(brief ? `${brief}\n\nVariação: ` : ""); setThumbnailMode(true);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".tx-ai-tool-panel textarea")?.focus());
  }

  const metrics = useMemo(() => channelContext ? [
    { label: "Inscritos", value: Number(channelContext.subscribers || 0).toLocaleString("pt-BR"), icon: Users },
    { label: "Visualizações", value: Number(channelContext.totalViews || 0).toLocaleString("pt-BR"), icon: Eye },
    { label: "Vídeos", value: Number(channelContext.videoCount || 0).toLocaleString("pt-BR"), icon: Video },
  ] : [], [channelContext]);

  const visible = messages.map((m, i) => ({ m, i })).slice(isFresh ? 1 : 0);
  const lastAssistantIndex = messages.length - 1 >= 0 && messages[messages.length - 1].role === "assistant" ? messages.length - 1 : -1;
  const canRetry = !busy && !!error && messages[messages.length - 1]?.role === "user";
  const remaining = quota ? quota.remaining ?? Math.max(0, quota.limit - quota.used) : null;
  const dailyMode = quota?.model === "daily" && !!quota.daily;
  // Pílula do topo: no modelo diário mostra o que sobra hoje; zerado o dia, mostra o resto (mês + extras).
  const pillValue = dailyMode ? (quota!.daily!.remaining > 0 ? quota!.daily!.remaining : remaining || 0) : remaining || 0;
  const pillUnit = dailyMode ? (quota!.daily!.remaining > 0 ? "hoje" : "no saldo") : "créditos";
  const pillLow = dailyMode ? quota!.daily!.remaining <= Math.max(2, Math.round(quota!.daily!.limit * 0.2)) : remaining !== null && remaining < 20;
  const pillTitle = !quota ? "" : dailyMode
    ? `Plano ${quota.planLabel}: ${quota.daily!.remaining} de ${quota.daily!.limit} créditos de hoje (renovam à meia-noite) · ${quota.monthly?.remaining ?? 0} no saldo do mês${quota.packBalance ? ` · ${quota.packBalance} extras` : ""}. Clique para ver ou comprar mais.`
    : `Plano ${quota.planLabel}: ${quota.used} de ${quota.limit} créditos do mês usados${quota.packBalance ? ` · ${quota.packBalance} créditos de pacotes` : ""}. Clique para comprar mais.`;
  const filteredChannelVideos = useMemo(() => {
    const normalize = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("pt-BR");
    const query = normalize(videoQuery.trim());
    return videoLibrary.filter(video => !query || normalize(video.title).includes(query));
  }, [videoLibrary, videoQuery]);

  return (
    <main className={`tx-ai-workspace ${showContext ? "has-context" : ""}`}>
      {historyOpen && <button type="button" aria-label="Fechar conversas" className="tx-ai-scrim" onClick={() => setHistoryOpen(false)} />}
      <aside className={`tx-ai-history ${historyOpen ? "is-open" : ""}`}>
        <div className="flex items-center justify-between px-2 pb-3">
          <div className="flex items-center gap-2.5">
            <span className="tx-ai-brand-mark"><Sparkles size={15}/></span>
            <div><p className="text-[14px] font-extrabold tracking-tight">TubeX AI</p><p className="text-[11px] text-[var(--tx-muted)]">Copiloto do criador</p></div>
          </div>
          <button onClick={() => setHistoryOpen(false)} title="Fechar" className="tx-ai-icon-btn tx-ai-only-mobile"><X size={16}/></button>
        </div>
        <button onClick={newChat} className="tx-ai-new-chat"><Plus size={16}/> Nova conversa</button>
        <div className="mt-5 px-2"><p className="tx-ai-section-label">Recentes</p></div>
        <div className="mt-2 flex-1 space-y-0.5 overflow-y-auto px-1">
          {sessions.map(s => (
            <div key={s.id} className={`tx-ai-history-item ${s.id === activeId ? "is-active" : ""}`}>
              <button onClick={() => { setActiveId(s.id); setError(""); setHistoryOpen(false); setTyping(null); }} className="tx-ai-history-open">
                <MessageSquare size={15}/><span>{s.title}</span>
              </button>
              <button onClick={() => deleteChat(s.id)} className="tx-ai-history-delete" title="Apagar conversa" aria-label={`Apagar conversa ${s.title}`}><Trash2 size={14}/></button>
            </div>
          ))}
        </div>
        <div className="mt-3 border-t border-[var(--tx-border)] px-1 pt-3">
          <div className="flex items-center gap-2.5 rounded-xl bg-[var(--tx-surface-2)] p-3">
            <span className={`h-2 w-2 shrink-0 rounded-full ${channelContext?.channelName ? "bg-emerald-400" : "bg-amber-400"}`}/>
            <div className="min-w-0"><p className="truncate text-[12px] font-bold">{channelContext?.channelName || "Canal não conectado"}</p><p className="text-[11px] text-[var(--tx-muted)]">{channelContext?.channelName ? "Contexto disponível" : "Conecte pelo Feed"}</p></div>
          </div>
        </div>
      </aside>

      <section className="tx-ai-main">
        <header className="tx-ai-topbar">
          <div className="flex min-w-0 items-center gap-2">
            <button onClick={() => setHistoryOpen(true)} className="tx-ai-icon-btn tx-ai-only-mobile" title="Conversas" aria-label="Abrir conversas"><Menu size={16}/></button>
            <div className="min-w-0">
              <p className="truncate text-[14px] font-bold">{active?.title || "Nova conversa"}</p>
              <p className="mt-0.5 hidden text-[12px] text-[var(--tx-muted)] sm:block">{mode === "fast" ? "Modo rápido" : "Análise profunda"}{channelContext?.channelName ? ` · ${channelContext.channelName}` : ""}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {quota && <button type="button" onClick={() => { setStoreError(""); setStoreOpen(true); }} title={pillTitle} aria-label={pillTitle} className={`tx-ai-quota tx-ai-quota-btn ${pillLow ? "is-low" : ""}`}><Coins size={12}/>{quota.planLabel} · {fmt(pillValue)}<span className="tx-ai-hide-mobile">{pillUnit}</span><Plus size={12} className="tx-ai-quota-plus"/></button>}
            <button onClick={newChat} className="tx-ai-icon-btn tx-ai-only-mobile" title="Nova conversa" aria-label="Nova conversa"><Plus size={16}/></button>
            <button onClick={() => setShowContext(v => !v)} className="tx-ai-icon-btn tx-ai-hide-mobile" title="Painel do canal" aria-pressed={showContext}>{showContext ? <PanelRightClose size={16}/> : <PanelRightOpen size={16}/>}</button>
          </div>
        </header>

        <div className="tx-ai-content">
          <div className="tx-ai-thread" ref={scrollRef} onScroll={onThreadScroll} aria-live="polite">
            <div className="tx-ai-thread-inner">
            {isFresh && (
              <div className="tx-ai-welcome">
                <div className="tx-ai-orb"><span><Sparkles size={24}/></span></div>
                <h1>Como posso ajudar seu canal <em>hoje?</em></h1>
                <p>Analise dados, descubra oportunidades e transforme ideias em conteúdo melhor, tudo em uma conversa.</p>
                <div className="tx-ai-starters">
                  {starters.map(({icon: Icon,title,text}) => (
                    <button key={title} onClick={() => title === "Crie uma thumbnail" ? setThumbnailMode(true) : send(text)} className="tx-ai-starter">
                      <span className="tx-ai-starter-icon"><Icon size={17}/></span><span className="min-w-0"><b>{title}</b><small>{title === "Crie uma thumbnail" ? "Desenvolva uma capa para seu vídeo" : text.length > 64 ? `${text.slice(0,64)}…` : text}</small></span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {visible.map(({ m, i }) => {
              const isLive = !!live && live.sessionId === active?.id && live.index === i;
              const isTyping = isLive || (typing && typing.sessionId === active?.id && typing.index === i);
              const content = isLive ? liveMarkdown(m.content) : isTyping ? hidePartialMarkdown(m.content.slice(0, typing!.shown)) : m.content;
              return (
                <div key={`${activeId}-${i}`} className={`tx-ai-message-row ${m.role === "user" ? "user" : "assistant"}`}>
                  {m.role === "assistant" && <span className="tx-ai-avatar"><Sparkles size={14}/></span>}
                  <div className="tx-ai-message-col">
                    <div className={`tx-ai-message ${m.role === "user" ? "user" : "assistant"} ${isTyping ? "is-typing" : ""}`}>{m.role === "assistant" ? <AssistantMessage content={content} /> : m.content}</div>
                    {m.image && <figure className="tx-ai-generated tx-ai-generated-inline"><img src={m.image} alt="Thumbnail gerada pelo TubeX AI" loading="lazy"/><figcaption><button type="button" onClick={() => downloadImage(m.image!)}><Download size={14}/> Salvar imagem</button><button type="button" onClick={() => thumbnailVariation(i)}><RefreshCw size={14}/> Fazer variação</button></figcaption></figure>}
                    {m.role === "assistant" && m.kind === "thumb-offer" && i > 0 && messages[i - 1]?.role === "user" && (
                      <div className="mt-2 flex flex-wrap gap-2 self-start">
                        {!thumbnailMode && <button type="button" className="tx-ai-generate-btn" disabled={imageBusy} onClick={() => { setThumbnailPrompt(messages[i - 1].content.replace(/\n📎 .*$/, "").slice(0, 1800)); setThumbnailMode(true); }}><WandSparkles size={14}/> Abrir a geração da imagem</button>}
                        <button type="button" className="tx-ai-tool-btn" disabled={busy} onClick={() => { setThumbnailMode(false); setThumbVideoRefs([]); void send(THUMB_TEXT_ONLY + messages[i - 1].content.replace(/\n📎 .*$/, "")); }}><MessageSquare size={14}/><span>Quero só ideias em texto</span></button>
                      </div>
                    )}
                    {m.role === "assistant" && m.kind !== "thumb-offer" && !isTyping && !m.image && i > 0 && messages[i - 1]?.role === "user" && !messages[i - 1].content.startsWith(THUMB_TEXT_ONLY) && THUMB_REQUEST.test(messages[i - 1].content) && !messages[i - 1].content.startsWith("Criar thumbnail: ") && (
                      <button type="button" className="tx-ai-generate-btn mt-2 self-start" disabled={imageBusy} onClick={() => { setThumbnailPrompt(messages[i - 1].content.slice(0, 1800)); setThumbnailMode(true); }}>
                        <WandSparkles size={14}/> Gerar a imagem desta thumbnail
                      </button>
                    )}
                    {m.role === "assistant" && !isTyping && i > 0 && (
                      <div className="tx-ai-message-actions">
                        <button type="button" onClick={() => copyMessage(m.content, i)} title="Copiar resposta">{copiedIndex === i ? <Check size={14}/> : <Copy size={14}/>}<span>{copiedIndex === i ? "Copiado" : "Copiar"}</span></button>
                        {i === lastAssistantIndex && !busy && !m.image && <button type="button" onClick={regenerate} title="Gerar outra resposta"><RefreshCw size={14}/><span>Gerar novamente</span></button>}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
            {busy && !live && <div className="tx-ai-message-row assistant"><span className="tx-ai-avatar is-thinking"><Sparkles size={14}/></span><div className="tx-ai-thinking"><span/><span/><span/> <small key={phase}>{phase === "queue" ? `Muita gente usando agora. Sua mensagem sai em ${queueWait}s (sem gastar créditos)…` : PHASE_LABEL[phase] || (mode === "deep" ? "Analisando com profundidade…" : "Pensando…")}</small></div></div>}
            {imageBusy && <div className="tx-ai-message-row assistant"><span className="tx-ai-avatar is-thinking"><ImagePlus size={14}/></span><div className="tx-ai-image-pending"><div className="tx-ai-image-shimmer"><WandSparkles size={22}/></div><small>Criando sua thumbnail · {imageElapsed}s <span>· costuma levar de 20 a 60s</span></small></div></div>}
            {error && <div className="tx-ai-error"><span>{error}</span><div className="flex items-center gap-2">{canRetry && <button onClick={retry} className="tx-ai-retry"><RefreshCw size={13}/> Tentar novamente</button>}<button onClick={() => { setError(""); setUpgradeRequired(false); }} aria-label="Fechar aviso"><X size={14}/></button></div></div>}
            {creditNotice && <div className={`tx-credit-notice ${creditNotice === "success" ? "is-success" : ""}`}><span>{creditNotice === "success" ? <><Check size={14}/> Pagamento recebido! Seus créditos entram em instantes{quota?.packBalance ? `. Saldo de pacotes: ${fmt(quota.packBalance)}` : ""}.</> : "Compra cancelada. Nenhum valor foi cobrado."}</span><button onClick={() => setCreditNotice("")} aria-label="Fechar aviso"><X size={14}/></button></div>}
            {upgradeRequired && <div className="tx-credit-out"><div className="tx-credit-out-head"><span className="tx-credit-pack-icon is-gold"><Sparkles size={16}/></span><div><b>{quota?.model === "daily" ? (quota.fairUseBlocked ? "Limite de uso justo do plano" : "Seus créditos de hoje acabaram") : "Seus créditos acabaram"}</b><p>{quota?.model === "daily" && quota.daily && !quota.fairUseBlocked ? `Eles renovam à meia-noite (${untilReset(quota.daily.resetsAt)}). Para continuar agora, escolha um pacote avulso ou faça upgrade do plano.` : "Escolha um pacote avulso para continuar agora ou faça upgrade do plano."}</p></div></div><CreditStore quota={quota} packs={packs} upgrade={upgrade} buying={buying} onBuy={buyPack} error={storeError} compact/></div>}
            </div>
          </div>

          <div className="tx-ai-composer-wrap">
            {!atBottom && !isFresh && <button type="button" className="tx-ai-jump" onClick={() => { stickRef.current = true; scrollToBottom(); }} aria-label="Ir para o fim da conversa"><ArrowDown size={16}/></button>}
            {thumbnailMode && <div className="tx-ai-tool-panel">
              <div className="flex items-center justify-between"><div className="flex items-center gap-2 text-[13px] font-bold"><ImagePlus size={16} className="text-[var(--tx-blue)]"/> Criar thumbnail</div><button onClick={() => setThumbnailMode(false)} className="tx-ai-icon-btn" aria-label="Fechar"><X size={14}/></button></div>
              <textarea value={thumbnailPrompt} onChange={e => setThumbnailPrompt(e.target.value)} onPaste={pasteThumbnailReferences} onKeyDown={e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void generateThumbnail(); } }} placeholder="Descreva o vídeo, o conceito visual, texto da capa e elementos que deseja incluir... (Ctrl+V para colar uma imagem de referência)" rows={3}/>
              <input ref={thumbnailAttachmentRef} type="file" multiple accept="image/*" className="hidden" onChange={event => { void addThumbnailReferences(Array.from(event.target.files || [])); event.target.value = ""; }}/>
              {(thumbVideoRefs.length > 0 || selectedVideos.length > 0) && <div className="mt-2 rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-3">
                {thumbVideoRefs.length > 0 ? <>
                  <p className="text-xs font-bold">Capa atual usada como base</p>
                  <p className="mt-0.5 text-[10px] text-[var(--tx-muted)]">A IA cria uma versão nova a partir dela. A capa no YouTube não muda até você enviar a nova no YouTube Studio.</p>
                  <div className="mt-2 flex flex-wrap gap-2">{thumbVideoRefs.map(video => <span key={video.id} className="flex max-w-[230px] items-center gap-2 rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface)] p-1.5 text-[10px]">
                    {video.thumbnail && <img src={video.thumbnail} alt="" className="h-8 w-12 shrink-0 rounded object-cover"/>}
                    <span className="min-w-0 truncate">{video.title}</span>
                    <button type="button" disabled={imageBusy} onClick={() => setThumbVideoRefs(current => current.filter(item => item.id !== video.id))} className="shrink-0 rounded p-1 hover:bg-black/10" aria-label={"Não usar a capa de " + video.title}><X size={12}/></button>
                  </span>)}</div>
                </> : <button type="button" className="tx-ai-tool-btn" disabled={imageBusy || thumbnailFiles.length >= 3} onClick={() => setThumbVideoRefs(selectedVideos.slice(0, 3 - thumbnailFiles.length))}><RefreshCw size={14}/><span>Refazer a capa {selectedVideos.length === 1 ? "do vídeo escolhido" : `dos ${Math.min(selectedVideos.length, 3)} vídeos escolhidos`}</span></button>}
              </div>}
              <div className="mt-2 rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2"><div><p className="text-xs font-bold">Imagens de referência</p><p className="mt-0.5 text-[10px] text-[var(--tx-muted)]">Fotos, personagens ou capas para inspirar o resultado · até 3 imagens de qualquer tamanho (reduzimos automaticamente)</p></div><button type="button" onClick={() => thumbnailAttachmentRef.current?.click()} disabled={imageBusy || preparingRefs || thumbnailFiles.length + thumbVideoRefs.length >= 3} className="tx-ai-tool-btn">{preparingRefs ? <LoaderCircle size={14} className="animate-spin"/> : <Plus size={14}/>}<span>{preparingRefs ? "Preparando…" : "Adicionar imagens"}</span></button></div>
                {thumbnailFiles.length > 0 && <div className="mt-3 flex flex-wrap gap-2">{thumbnailFiles.map((file, index) => <ThumbnailReferencePreview key={`${file.name}:${index}`} file={file} disabled={imageBusy} onRemove={() => setThumbnailFiles(items => items.filter((_, i) => i !== index))}/>)}</div>}
              </div>
              <div className="flex items-center justify-between gap-3"><p className="text-[10px] text-[var(--tx-muted)]">{thumbnailPrompt.trim().length > 0 && thumbnailPrompt.trim().length < 5 ? "Descreva um pouco mais (mínimo 5 letras)." : (!thumbInfo ? "Verificando quantas thumbnails do seu plano ainda restam…" : thumbInfo.unlimited ? "Gera a imagem pronta. Se falhar, não conta." : `Gera a imagem pronta. Seu plano: ${thumbInfo.usedToday} de ${thumbInfo.perDay} hoje${thumbInfo.perMonth > 0 ? ` · ${thumbInfo.usedMonth} de ${thumbInfo.perMonth} no mês` : ""} (site + extensão). ${thumbIncluded ? "Esta não gasta créditos." : "A cota acabou: esta custa 100 créditos."} Se falhar, não conta.`)}</p><button onClick={() => void generateThumbnail()} disabled={imageBusy || preparingRefs || thumbnailPrompt.trim().length < 5} className="tx-ai-generate-btn">{imageBusy ? <><LoaderCircle size={14} className="animate-spin"/> Gerando…</> : <><WandSparkles size={14}/> {!thumbInfo ? "Gerar thumbnail" : thumbIncluded ? "Gerar thumbnail · incluída no plano" : "Gerar thumbnail · 100 créditos"}</>}</button></div>
            </div>}
            <form onSubmit={e => { e.preventDefault(); void send(); }} className="tx-ai-composer">
              {selectedVideos.length > 0 && <div className="flex flex-wrap gap-2 pb-2">
                {selectedVideos.map(video => <span key={video.id} className="flex max-w-[230px] items-center gap-2 rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] p-1.5 text-[10px]">
                  {video.thumbnail && <img src={video.thumbnail} alt="" className="h-8 w-12 shrink-0 rounded object-cover"/>}
                  <span className="min-w-0 truncate">{video.title} · {fmt(video.views)} visualizações</span>
                  <button type="button" onClick={() => setSelectedVideos(current => current.filter(item => item.id !== video.id))} className="shrink-0 rounded p-1 hover:bg-black/10" aria-label={"Remover " + video.title}><X size={12}/></button>
                </span>)}
              </div>}
              {attachments.length > 0 && <div className="flex flex-wrap gap-2 pb-2">{attachments.map((file,index)=><span key={`${file.name}:${index}`} className="flex items-center gap-2 rounded-lg border border-[var(--tx-border)] bg-[var(--tx-surface-2)] px-2 py-1 text-[10px]"><Paperclip size={12}/><span className="max-w-48 truncate">{file.name}</span><button type="button" onClick={()=>setAttachments(items=>items.filter((_,i)=>i!==index))} aria-label={`Remover ${file.name}`}><X size={12}/></button></span>)}</div>}
              <input ref={attachmentRef} type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif,.txt,.md,.csv,.json" className="hidden" onChange={event=>{const added=Array.from(event.target.files||[]);setAttachments(current=>[...current,...added].slice(0,3));event.target.value="";}}/>
              <textarea ref={textareaRef} value={prompt} onChange={e => setPrompt(e.target.value)} onPaste={pasteChatImages} onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} rows={1} placeholder="Pergunte ao TubeX AI..." aria-label="Mensagem para o TubeX AI" enterKeyHint="send" />
              <div className="tx-ai-composer-tools">
                <div className="flex items-center gap-1">
                  <button type="button" onClick={()=>attachmentRef.current?.click()} className="tx-ai-tool-btn" title="Anexar imagens ou documentos"><Paperclip size={15}/><span>Arquivo</span></button>
                  <button type="button" onClick={() => void openVideoPicker()} className="tx-ai-tool-btn" title="Adicionar vídeo como contexto"><Plus size={15}/><span>Vídeo</span></button>
                  <button type="button" onClick={() => setThumbnailMode(v => !v)} className={`tx-ai-tool-btn ${thumbnailMode ? "active" : ""}`}><ImagePlus size={15}/><span>Thumbnail</span></button>
                  <div className="relative">
                    <button type="button" onClick={() => setModeOpen(v => !v)} className="tx-ai-tool-btn" aria-expanded={modeOpen}>{mode === "fast" ? <Sparkles size={14}/> : <WandSparkles size={14}/>}<span>{mode === "fast" ? "Rápido" : "Profundo"}</span><ChevronDown size={12}/></button>
                    {modeOpen && <div className="tx-ai-mode-menu"><button type="button" onClick={() => {setMode("fast");setModeOpen(false)}}><Sparkles size={14}/><span><b>Rápido</b><small>Respostas diretas e objetivas</small></span>{mode === "fast" && <Check size={13}/>}</button><button type="button" onClick={() => {setMode("deep");setModeOpen(false)}}><WandSparkles size={14}/><span><b>Análise profunda</b><small>Mais contexto e recomendações</small></span>{mode === "deep" && <Check size={13}/>}</button></div>}
                  </div>
                </div>
                {busy || typing
                  ? <button type="button" onClick={stop} className="tx-ai-send is-stop" aria-label="Parar resposta" title="Parar"><Square size={13} fill="currentColor"/></button>
                  : <button type="submit" disabled={!prompt.trim()&&!attachments.length} className="tx-ai-send" aria-label="Enviar"><ArrowUp size={18}/></button>}
              </div>
            </form>
            <p className="tx-ai-disclaimer">O TubeX AI pode cometer erros. Confira métricas antes de tomar decisões. <span className="tx-ai-hide-mobile">Enter envia · Shift+Enter quebra linha</span></p>
          </div>
        </div>
      </section>

      {showContext && <aside className="tx-ai-context">
        <div className="flex items-center justify-between"><p className="tx-ai-section-label">Contexto do canal</p><button onClick={() => setShowContext(false)} className="tx-ai-icon-btn" aria-label="Fechar painel"><X size={14}/></button></div>
        {channelContext?.channelName ? <>
          <div className="tx-ai-channel-card">
            <div className="tx-ai-channel-avatar">{channelContext?.channelThumbnail ? <img src={channelContext.channelThumbnail} alt="Logo do canal"/> : <Video size={20}/>}</div>
            <div className="min-w-0"><p className="truncate text-[13px] font-bold">{channelContext.channelName}</p><p className="mt-1 text-[11px] text-emerald-400">Conectado ao TubeX</p></div>
          </div>
          <div className="tx-ai-metrics">{metrics.map(({label,value,icon: Icon}) => <div key={label}><span><Icon size={13}/>{label}</span><b>{value}</b></div>)}</div>
          <div className="tx-ai-context-note"><Sparkles size={14}/><p>A IA usa estes dados como contexto. Métricas privadas, como CTR e retenção, dependem da autorização do YouTube Analytics.</p></div>
        </> : <div className="tx-ai-connect-card"><div className="tx-ai-connect-icon"><Video size={20}/></div><b>Conecte seu canal</b><p>Carregue os dados do canal no Feed para personalizar as análises do TubeX AI.</p><button onClick={() => window.dispatchEvent(new CustomEvent("tubex-navigate-tab", { detail: "feed" }))}>Abrir Feed <ArrowUp size={13}/></button></div>}
        <div className="mt-6"><p className="tx-ai-section-label">O que posso fazer</p><div className="mt-2 space-y-1">{["Diagnóstico do canal","Análise de vídeos","Estratégia de conteúdo","Criação de thumbnails"].map((v)=><div key={v} className="tx-ai-capability"><Check size={13}/>{v}</div>)}</div></div>
      </aside>}
    {videoPickerOpen && typeof document !== "undefined" && createPortal(<div className="fixed inset-0 z-[90] flex items-center justify-center p-3 sm:p-6" role="dialog" aria-modal="true" aria-label="Selecionar vídeos do canal">
      <button type="button" className="absolute inset-0 bg-black/65 backdrop-blur-sm" aria-label="Fechar seletor de vídeos" onClick={() => setVideoPickerOpen(false)}/>
      <section className="relative z-10 flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--tx-border)] bg-[var(--tx-surface)] shadow-2xl">
        <header className="flex items-center justify-between gap-3 border-b border-[var(--tx-border)] p-4 sm:p-5">
          <div><p className="tx-ai-section-label">CONTEXTO DA ANÁLISE</p><h2 className="mt-1 text-lg font-black">Adicionar vídeos</h2><p className="mt-1 text-xs text-[var(--tx-muted)]">{videoLibraryLoadedFor ? fmt(videoLibrary.length) + " vídeos encontrados" : "Pesquise e selecione até 5 vídeos"} · {selectedVideos.length}/5 selecionados</p></div>
          <button type="button" onClick={() => setVideoPickerOpen(false)} className="tx-ai-icon-btn" aria-label="Fechar"><X size={16}/></button>
        </header>
        <div className="border-b border-[var(--tx-border)] p-3 sm:p-4">
          <label className="flex items-center gap-2 rounded-xl border border-[var(--tx-border)] bg-[var(--tx-surface-2)] px-3"><Search size={15} className="shrink-0 text-[var(--tx-muted)]"/><input autoFocus value={videoQuery} onChange={e => { setVideoQuery(e.target.value); setVisibleVideoCount(40); }} placeholder="Pesquisar pelo título do vídeo..." className="h-10 min-w-0 flex-1 bg-transparent text-sm outline-none"/></label>
        </div>
        {videoLoadError && <div className="mx-4 mt-3 flex items-center justify-between gap-3 rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 text-xs text-amber-500"><span>{videoLoadError}</span><button type="button" className="shrink-0 underline" onClick={() => { setVideoPickerOpen(false); window.dispatchEvent(new CustomEvent("tubex-navigate-tab", { detail: "feed" })); }}>Abrir Feed</button></div>}
        <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
          {videoLoading ? <div className="flex min-h-40 items-center justify-center gap-2 text-sm text-[var(--tx-muted)]"><LoaderCircle size={18} className="animate-spin"/> Carregando todos os vídeos do canal…</div>
            : !filteredChannelVideos.length ? <div className="py-12 text-center text-sm text-[var(--tx-muted)]">{videoLibrary.length ? "Nenhum vídeo corresponde a essa busca." : "Nenhum vídeo disponível para este canal."}</div>
            : <div className="grid gap-2 sm:grid-cols-2">{filteredChannelVideos.slice(0, visibleVideoCount).map(video => {
              const isSelected = selectedVideos.some(item => item.id === video.id);
              return <button type="button" key={video.id} onClick={() => toggleSelectedVideo(video)} className={`flex min-w-0 items-center gap-3 rounded-xl border p-2.5 text-left transition ${isSelected ? "border-[var(--tx-accent)] bg-[var(--tx-accent-soft)]" : "border-[var(--tx-border)] hover:bg-[var(--tx-surface-2)]"}`}>
                <span className="relative h-[58px] w-[96px] shrink-0 overflow-hidden rounded-lg bg-[var(--tx-surface-2)]">{video.thumbnail ? <img src={video.thumbnail} alt="" className="h-full w-full object-cover"/> : <Video size={18} className="m-auto mt-5 text-[var(--tx-muted)]"/>}</span>
                <span className="min-w-0 flex-1"><b className="line-clamp-2 text-xs leading-4">{video.title}</b><small className="mt-1 block text-[10px] text-[var(--tx-muted)]"><Eye size={11} className="mr-1 inline"/> {fmt(video.views)} visualizações{video.publishedAt ? " · " + new Date(video.publishedAt).toLocaleDateString("pt-BR") : ""}</small></span>
                <span className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border ${isSelected ? "border-[var(--tx-accent)] bg-[var(--tx-accent)] text-white" : "border-[var(--tx-border)]"}`}>{isSelected && <Check size={12}/>}</span>
              </button>;
            })}</div>}
          {!videoLoading && filteredChannelVideos.length > visibleVideoCount && <button type="button" onClick={() => setVisibleVideoCount(value => value + 40)} className="tx-btn tx-btn-secondary mx-auto mt-4">Carregar mais vídeos</button>}
        </div>
        <footer className="flex items-center justify-between gap-3 border-t border-[var(--tx-border)] p-3 sm:p-4"><span className="text-[10px] text-[var(--tx-muted)]">Os vídeos escolhidos serão enviados como contexto junto da sua pergunta.</span><button type="button" onClick={() => setVideoPickerOpen(false)} className="tx-btn tx-btn-primary shrink-0">Concluir seleção</button></footer>
      </section>
    </div>, document.body)}
    {storeOpen && typeof document !== "undefined" && createPortal(<div className="tx-credit-modal" role="dialog" aria-modal="true" aria-label="Créditos do TubeX AI">
        <button type="button" className="tx-credit-modal-scrim" aria-label="Fechar" onClick={() => setStoreOpen(false)}/>
        <div className="tx-credit-modal-card">
          <div className="tx-credit-modal-head"><div><p className="tx-credit-eyebrow">TubeX AI</p><h3>Créditos do <span className="tx-gold">TubeX AI</span></h3><p className="tx-credit-sub">Escolha um pacote e pague em um clique. Os créditos extras somam ao seu plano.</p></div><button onClick={() => setStoreOpen(false)} className="tx-ai-icon-btn" aria-label="Fechar"><X size={16}/></button></div>
          <CreditStore quota={quota} packs={packs} upgrade={upgrade} buying={buying} onBuy={buyPack} error={storeError}/>
        </div>
      </div>, document.body)}
    </main>
  );
}
