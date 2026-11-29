/** Always brand Resend messages as TubeX, even when the env value is only an address/domain. */
export function getResendFromEmail() {
  const configured = String(process.env.RESEND_FROM_EMAIL || "").trim();
  if (!configured) return "";
  const address = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;
  const namedAddress = configured.match(/<\s*([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)\s*>/);
  const email = address.test(configured) ? configured : namedAddress?.[1];
  if (email) return `TubeX <${email}>`;

  const domain = configured.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(domain)) {
    return `TubeX <suporte@${domain}>`;
  }
  return "";
}
