const escapeHtml = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char] || char));

export function buildAchievementEmail(input: { title: unknown; description: unknown; channel: unknown; value: unknown }) {
  const title = escapeHtml(input.title || "Conquista TubeX");
  const description = escapeHtml(input.description || "Você alcançou um novo marco.");
  const channel = escapeHtml(input.channel || "Seu canal");
  const value = new Intl.NumberFormat("pt-BR").format(Number(input.value || 0));
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://tubex.app.br";
  return `<!doctype html><html><body style="margin:0;background:#f2f3f6;font-family:Arial,sans-serif;padding:28px 12px"><div style="max-width:600px;margin:auto;background:#171923;border-radius:24px;padding:34px;color:#fff;text-align:center"><div style="font-size:26px;font-weight:900">Tube<span style="color:#f4c542">X</span></div><p style="margin-top:34px;color:#f4c542;font-size:12px;font-weight:800;letter-spacing:3px">CONQUISTA DESBLOQUEADA</p><div style="margin:24px auto;width:150px;height:150px;border-radius:50%;background:linear-gradient(145deg,#ffe18a,#e99a25);border:8px solid #d98d1e;line-height:150px;font-size:76px;color:#68400d">★</div><h1 style="font-size:30px;line-height:1.15">${title}</h1><p style="font-size:42px;font-weight:900;color:#f4c542;margin:18px 0">${value}</p><p style="font-size:17px;color:#e3e5eb">${channel}</p><p style="color:#c6cad4;line-height:1.6">${description}</p><div style="margin-top:30px;padding:14px;border:1px solid #555967;border-radius:999px;font-size:12px;font-weight:800;letter-spacing:1px">SUA EVOLUÇÃO MERECE SER RECONHECIDA</div><p style="margin-top:30px;color:#aeb3c2;font-size:12px">TubeX · Descubra, Otimize e Domine o YouTube</p><a href="${appUrl}/dashboard" style="display:inline-block;margin-top:10px;background:#f4c542;color:#171923;text-decoration:none;padding:13px 22px;border-radius:9px;font-weight:800">VER MINHAS CONQUISTAS</a></div></body></html>`;
}
