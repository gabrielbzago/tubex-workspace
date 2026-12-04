import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/tubex-backend";
import { resolveAccountPlan } from "@/lib/tubex-plan";
import { AI_CREDIT_COSTS, aiPlanKey, creditsExhaustedMessage, estimateThumbnailCostUsd, recordAISpend, reserveCredits, releaseCredits, type CreditReservation } from "@/lib/tubex-ai-credits";
import { AI_UPGRADE_PATH } from "@/lib/tubex-ai-packs";
import { logAIChat } from "@/lib/tubex-ai-log";

export const runtime = "nodejs";
// Geração com referência pode passar de 60s; o navegador espera até ~115s.
export const maxDuration = 120;

export async function POST(request: Request) {
  const startedAt = Date.now();
  const user = await getAuthenticatedUser(request);
  if (!user) return NextResponse.json({ error: "Sessão expirada. Entre novamente." }, { status: 401 });
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "Configure OPENAI_API_KEY na Vercel para gerar thumbnails." }, { status: 503 });

  let reserved = false;
  let reservation: CreditReservation | null = null;
  try {
    const { prompt, title, references: rawReferences } = await request.json();
    const brief = String(prompt || title || "").trim();
    if (brief.length < 5 || brief.length > 1800) return NextResponse.json({ error: "Descreva a thumbnail em pelo menos 5 caracteres (máximo 1.800)." }, { status: 400 });
    const references = Array.isArray(rawReferences) ? rawReferences : [];
    if (references.length > 3) return NextResponse.json({ error: "Anexe no máximo 3 imagens de referência." }, { status: 400 });
    let totalReferenceBytes = 0;
    const imageInputs: { image_url: string }[] = [];
    for (const reference of references) {
      const dataUrl = String(reference?.dataUrl || "");
      const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) return NextResponse.json({ error: "Uma imagem de referência não é PNG, JPG ou WebP válido." }, { status: 400 });
      const bytes = Buffer.from(match[2], "base64");
      if (!bytes.length || bytes.length > 2_000_000) return NextResponse.json({ error: "Uma imagem de referência ficou grande demais mesmo depois de reduzida. Tente outra imagem." }, { status: 400 });
      totalReferenceBytes += bytes.length;
      if (totalReferenceBytes > 3_200_000) return NextResponse.json({ error: "As referências somadas ficaram grandes demais. Remova uma imagem e tente de novo." }, { status: 400 });
      imageInputs.push({ image_url: dataUrl });
    }

    const resolved = await resolveAccountPlan(user);
    const plan = aiPlanKey(resolved.plan);
    const cost = AI_CREDIT_COSTS.thumbnail;
    // Thumbnail usa o saldo do mês (e depois pacotes), nunca a energia diária do chat.
    const attempt = await reserveCredits(user.id, plan, cost, "creative", { action: "thumbnail" });
    if (!attempt.allowed) {
      const quota = attempt.quota;
      await logAIChat(user, { kind: "thumbnail", ok: false, code: attempt.planBlocked ? "AI_FAIR_USE_LIMIT" : "AI_CREDITS_EXHAUSTED", action: "thumbnail", durationMs: Date.now() - startedAt });
      return NextResponse.json({
        error: creditsExhaustedMessage(quota, cost, "creative", "A thumbnail"),
        upgradeRequired: true,
        code: "AI_CREDITS_EXHAUSTED",
        quota,
        upgrade: AI_UPGRADE_PATH[plan] ?? null,
      }, { status: 429 });
    }
    reservation = attempt;
    reserved = true;

    const imagePrompt = `Crie uma thumbnail profissional para YouTube, proporção horizontal 16:9, resolução alta, composição cinematográfica, leitura imediata em tela pequena, foco visual único, contraste forte e acabamento premium. Siga fielmente o briefing do usuário. Inclua somente textos, nomes, logotipos, marcas e elementos que o usuário pedir explicitamente. Não acrescente o nome do canal, nome do criador, identidade TubeX, logotipo, marca d'água, assinatura ou qualquer texto por conta própria; o contexto do canal não autoriza adicionar branding à imagem. Se houver texto solicitado, escreva exatamente e corretamente em português. ${imageInputs.length ? "Use as imagens anexadas como referência visual de estilo, personagem ou composição; não adicione elementos que não foram solicitados." : ""} Brief do usuário: ${brief}`;
    const hasReferences = imageInputs.length > 0;
    const generationAbort = new AbortController();
    const generationTimeout = setTimeout(() => generationAbort.abort(), 110_000);
    let response: Response;
    try {
      response = await fetch(`https://api.openai.com/v1/images/${hasReferences ? "edits" : "generations"}`, {
        method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...(hasReferences ? { images: imageInputs } : {}), model: "gpt-image-2.5-flare", prompt: imagePrompt, size: "1536x1024", quality: "medium", output_format: "jpeg", output_compression: 90, n: 1 }),
        cache: "no-store", signal: generationAbort.signal,
      });
    } catch (error: any) {
      if (generationAbort.signal.aborted) throw new Error("A geração demorou mais que o normal.");
      throw error;
    } finally { clearTimeout(generationTimeout); }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      await releaseCredits(user.id, reservation); reserved = false;
      const providerMessage = String(data?.error?.message || "");
      console.error("[TubeX AI thumbnail]", response.status, providerMessage.slice(0, 300));
      await logAIChat(user, { kind: "thumbnail", ok: false, code: `OPENAI_${response.status}`, action: "thumbnail", durationMs: Date.now() - startedAt });
      const friendly = /safety|moderation|policy|rejected/i.test(providerMessage)
        ? "Esse pedido foi bloqueado pelo filtro de segurança do gerador de imagens. Ajuste a descrição (evite pessoas reais, marcas ou conteúdo sensível) e tente de novo. Seus créditos foram devolvidos."
        : response.status === 429
          ? "O gerador de imagens está ocupado agora. Tente de novo em alguns segundos; seus créditos foram devolvidos."
          : "Não foi possível gerar a thumbnail agora. Seus créditos foram devolvidos; tente novamente.";
      return NextResponse.json({ error: friendly, quota: attempt.quotaIfReleased }, { status: response.status === 429 ? 503 : 502 });
    }
    const b64 = data?.data?.[0]?.b64_json;
    if (!b64) throw new Error("O serviço não retornou a imagem.");
    reserved = false;
    const costUsd = estimateThumbnailCostUsd(imageInputs.length);
    await recordAISpend(user.id, reservation, costUsd);
    await logAIChat(user, { kind: "thumbnail", ok: true, action: "thumbnail", model: "gpt-image", credits: cost, durationMs: Date.now() - startedAt, costUsd });
    return NextResponse.json({
      image: `data:image/jpeg;base64,${b64}`,
      quota: attempt.quota,
    });
  } catch (error: any) {
    if (reserved) { try { await releaseCredits(user.id, reservation); } catch {} }
    console.error("[TubeX AI thumbnail]", error?.message || error);
    await logAIChat(user, { kind: "thumbnail", ok: false, code: "THUMBNAIL_FAILED", action: "thumbnail", durationMs: Date.now() - startedAt });
    return NextResponse.json({ error: `${error?.message || "Não foi possível gerar a thumbnail."} Os créditos reservados foram devolvidos.` }, { status: 500 });
  }
}
