"use client";

/**
 * Reduz imagens no navegador antes de enviar para a IA.
 * Celulares e prints de tela passam fácil de 3–8 MB; a Vercel aceita no máximo
 * ~4,5 MB por requisição. Aqui a imagem é redimensionada (lado maior até
 * `maxSide`) e salva como JPEG/WebP até caber em `maxBytes`, sem o usuário
 * precisar fazer nada.
 */
export type CompressedImage = { name: string; type: string; dataUrl: string; bytes: number; width: number; height: number };

const ACCEPTED = /^image\/(png|jpe?g|webp|gif|heic|heif|avif|bmp)$/i;
export const MAX_SOURCE_IMAGE_BYTES = 25 * 1024 * 1024;

export function isSupportedImage(file: File) {
  return ACCEPTED.test(file.type) || /\.(png|jpe?g|webp|gif|heic|heif|avif|bmp)$/i.test(file.name);
}

function dataUrlBytes(dataUrl: string) {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  return Math.floor(base64.length * 0.75);
}

async function loadBitmap(file: File): Promise<{ draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return { width: bitmap.width, height: bitmap.height, draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h), close: () => bitmap.close() };
    } catch {}
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Não foi possível abrir ${file.name}. Use PNG, JPG ou WebP.`));
      el.src = url;
    });
    return { width: img.naturalWidth, height: img.naturalHeight, draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h), close: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export async function compressImage(file: File, opts: { maxSide?: number; maxBytes?: number; type?: "image/jpeg" | "image/webp" } = {}): Promise<CompressedImage> {
  const maxSide = opts.maxSide ?? 1600;
  const maxBytes = opts.maxBytes ?? 900_000;
  const type = opts.type ?? "image/jpeg";
  if (file.size > MAX_SOURCE_IMAGE_BYTES) throw new Error(`${file.name} é muito grande (máx. 25 MB).`);

  const source = await loadBitmap(file);
  try {
    let scale = Math.min(1, maxSide / Math.max(source.width, source.height));
    let quality = 0.88;
    const baseName = file.name.replace(/\.[a-z0-9]+$/i, "") || "imagem";
    for (let attempt = 0; attempt < 7; attempt++) {
      const width = Math.max(1, Math.round(source.width * scale));
      const height = Math.max(1, Math.round(source.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Seu navegador não conseguiu processar a imagem.");
      // JPEG não tem transparência: fundo escuro neutro em vez de preto puro.
      ctx.fillStyle = "#0b1220"; ctx.fillRect(0, 0, width, height);
      ctx.imageSmoothingQuality = "high";
      source.draw(ctx, width, height);
      const dataUrl = canvas.toDataURL(type, quality);
      const bytes = dataUrlBytes(dataUrl);
      if (bytes <= maxBytes || attempt === 6) {
        if (bytes > maxBytes * 1.4) throw new Error(`Não consegui reduzir ${file.name} o suficiente. Tente outra imagem.`);
        return { name: `${baseName}.${type === "image/webp" ? "webp" : "jpg"}`, type, dataUrl, bytes, width, height };
      }
      // Primeiro baixa a qualidade um pouco, depois reduz o tamanho.
      if (quality > 0.72) quality -= 0.08; else scale *= 0.8;
    }
    throw new Error(`Não consegui preparar ${file.name}.`);
  } finally {
    source.close();
  }
}
