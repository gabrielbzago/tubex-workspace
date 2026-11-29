const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char] || char));

export function buildAchievementEmail(input: { title: unknown; description: unknown; channel: unknown; value: unknown; channelLogo?: unknown }) {
  const title = escapeHtml(input.title || "Conquista TubeX");
  const description = escapeHtml(input.description || "Você alcançou um novo marco.");
  const channel = escapeHtml(input.channel || "Seu canal");
  const value = new Intl.NumberFormat("pt-BR").format(Number(input.value || 0));
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://tubex.app.br";
  const rawLogo = String(input.channelLogo || "");
  let channelLogo = "";
  try { const url = new URL(rawLogo); if (url.protocol === "https:") channelLogo = escapeHtml(url.href); } catch {}
  const logoOrFallback = channelLogo
    ? `<img src="${channelLogo}" alt="Logo do canal ${channel}" width="144" height="144" style="display:block;width:144px;height:144px;border-radius:50%;object-fit:cover;border:7px solid #ffe18a;margin:0 auto">`
    : `<div style="margin:0 auto;width:144px;height:144px;border-radius:50%;background:linear-gradient(145deg,#ffe18a,#e99a25);border:8px solid #d98d1e;line-height:144px;font-size:76px;color:#68400d">★</div>`;
  const shareUrl = encodeURIComponent(`${appUrl}/dashboard`);
  const logoUrl = `${appUrl}/logo.png`;
  return `<!doctype html><html><body style="margin:0;background:#f2f3f6;font-family:Arial,sans-serif;padding:28px 12px"><div style="max-width:600px;margin:auto;background:#171923;border:3px solid #d8ad50;border-radius:24px;padding:30px;color:#fff;text-align:center;box-shadow:0 12px 36px rgba(16,21,34,.24)"><div style="padding:12px;border:1px solid #ffffff24;border-radius:16px"><img src="${logoUrl}" alt="TubeX" width="210" style="display:block;width:210px;max-width:80%;height:auto;margin:auto"></div><p style="margin-top:30px;color:#f4c542;font-size:12px;font-weight:800;letter-spacing:3px">CONQUISTA DESBLOQUEADA</p><div style="margin:24px auto">${logoOrFallback}</div><h1 style="font-size:30px;line-height:1.15">${title}</h1><p style="font-size:42px;font-weight:900;color:#f4c542;margin:18px 0">${value}</p><p style="font-size:17px;color:#e3e5eb">${channel}</p><p style="color:#c6cad4;line-height:1.6">${description}</p><div style="margin-top:30px;padding:14px;border:1px solid #555967;border-radius:999px;font-size:12px;font-weight:800;letter-spacing:1px">SUA EVOLUÇÃO MERECE SER RECONHECIDA</div><p style="margin:26px 0 10px;color:#c6cad4;font-size:12px;font-weight:700">COMPARTILHE ESTA CONQUISTA</p><div style="margin-bottom:24px"><a aria-label="Facebook" href="https://www.facebook.com/sharer/sharer.php?u=${shareUrl}" style="display:inline-block;margin:0 8px;width:36px;height:36px;line-height:36px;border-radius:50%;background:#1877f2;color:#fff;text-decoration:none;font-weight:900;font-family:Arial,sans-serif;font-size:24px">f</a><a aria-label="Instagram" href="https://www.instagram.com/" style="display:inline-block;margin:0 8px;width:36px;height:36px;line-height:36px;border-radius:12px;background:linear-gradient(45deg,#feda75,#d62976,#4f5bd5);color:#fff;text-decoration:none;font-weight:900;font-family:Arial,sans-serif;font-size:24px">◎</a><a aria-label="TikTok" href="https://www.tiktok.com/upload?lang=pt-BR" style="display:inline-block;margin:0 8px;width:36px;height:36px;line-height:36px;border-radius:50%;background:#050505;color:#fff;text-decoration:none;font-weight:900;font-family:Arial,sans-serif;font-size:22px">♪</a></div><p style="margin-top:22px;color:#aeb3c2;font-size:12px">TubeX · Descubra, Otimize e Domine o YouTube</p><a href="${appUrl}/dashboard" style="display:inline-block;margin-top:10px;background:#f4c542;color:#171923;text-decoration:none;padding:13px 22px;border-radius:9px;font-weight:800">VER MINHAS CONQUISTAS</a></div></body></html>`;
}
