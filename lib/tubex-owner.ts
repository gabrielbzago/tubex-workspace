import { supabaseAdmin } from "@/lib/supabase-admin";

const split = (value?: string) => String(value || "").split(",").map(v => v.trim()).filter(Boolean);
const OWNER_EMAILS = new Set([
  "gabrielbzago@gmail.com",
  ...split(process.env.OWNER_EMAILS),
  ...split(process.env.NEXT_PUBLIC_OWNER_EMAILS),
  process.env.NEXT_PUBLIC_OWNER_EMAIL || "",
].map(v => v.trim().toLowerCase()).filter(Boolean));
const OWNER_USER_IDS = new Set([
  ...split(process.env.OWNER_USER_IDS),
  ...split(process.env.NEXT_PUBLIC_OWNER_USER_IDS),
]);

/** E-mails do dono do site (o principal e os configurados no ambiente). */
export const ownerEmails = () => [...OWNER_EMAILS];

const OWNER_ROLES = new Set(["owner", "admin", "administrator"]);

function rowIsOwner(row: any) {
  if (!row) return false;
  const roles = [row.role, row.user_role, row.account_role, row.plan]
    .map(v => String(v || "").trim().toLowerCase());
  return roles.some(v => OWNER_ROLES.has(v)) || row.is_owner === true || row.is_admin === true;
}

/**
 * Autoriza pelo usuário autenticado do Supabase, nunca pelo canal do YouTube
 * selecionado no workspace. Os canais são contexto de análise, não identidade.
 */
export async function isTubeXOwner(user: any): Promise<boolean> {
  if (!user?.id) return false;
  if (await isOwnerIdentity(user)) return true;
  if (await ownerViaPrincipalLink(user)) return true;
  return ownsChannelOfOwner(user.id);
}

// Canal de marca: e-mail técnico @pages.plusgoogle.com ou conta sem e-mail.
const isBrandEmail = (value: unknown) => {
  const email = String(value || "").trim().toLowerCase();
  return !email.includes("@") || /@pages\.plusgoogle\.com$/i.test(email);
};

/**
 * [owner 2026-12-04] Canal de marca do owner: a conta Supabase do canal (e-mail técnico) só vira
 * owner se o servidor vinculou a ela a conta principal (app/api/account/principal-link grava
 * tubex_principal_user_id só com passe HMAC assinado por este servidor) E essa conta principal
 * for owner pela identidade direta. tubex_plan_emails sozinho NÃO basta: ele também é gravado
 * pelo "assinei com outro e-mail" (plan-link).
 */
async function ownerViaPrincipalLink(user: any): Promise<boolean> {
  try {
    if (!isBrandEmail(user?.email)) return false;
    const principalId = String(user?.app_metadata?.tubex_principal_user_id || "").trim();
    if (!principalId || principalId === String(user.id)) return false;
    const { data, error } = await supabaseAdmin.auth.admin.getUserById(principalId);
    const principal = data?.user;
    if (error || !principal?.id || !principal.email || isBrandEmail(principal.email)) return false;
    if (!(await isOwnerIdentity(principal))) return false;
    const linked = user.app_metadata?.tubex_plan_emails;
    const principalEmail = String(principal.email).trim().toLowerCase();
    return Array.isArray(linked) && linked.some((e: unknown) => String(e || "").trim().toLowerCase() === principalEmail);
  } catch {
    return false;
  }
}

/**
 * Caso a pessoa entre no TubeX escolhendo direto um canal de marca no login Google, o Supabase pode
 * criar outra conta (com um e-mail técnico da conta de marca). Ela continua owner quando:
 * - o consentimento Google desse canal veio de um e-mail owner (verificado no tokeninfo do Google), ou
 * - o mesmo canal também está conectado à conta TubeX do owner.
 * Ou seja, o owner continua ligado ao usuário/e-mail do owner; o canal só faz a ponte entre contas.
 */
async function ownsChannelOfOwner(userId: string): Promise<boolean> {
  try {
    const { data: mine } = await supabaseAdmin.from("tubex_google_channels").select("channel_id,google_email").eq("user_id", userId).limit(50);
    const rows = mine || [];
    if (rows.some((r: any) => OWNER_EMAILS.has(String(r.google_email || "").trim().toLowerCase()))) return true;
    const ids = rows.map((r: any) => String(r.channel_id)).filter(Boolean);
    if (!ids.length) return false;
    const { data: others } = await supabaseAdmin.from("tubex_google_channels").select("user_id").in("channel_id", ids).neq("user_id", userId).limit(20);
    for (const uid of new Set((others || []).map((r: any) => String(r.user_id)))) {
      const { data } = await supabaseAdmin.auth.admin.getUserById(uid);
      if (data?.user && await isOwnerIdentity(data.user)) return true;
    }
  } catch {}
  return false;
}

/**
 * [29/12/2026] E-mail de verdade do owner para receber testes. No canal de marca a conta logada tem um
 * e-mail técnico do Google (@pages.plusgoogle.com) que não recebe nada: usa o da conta principal.
 * Chame só depois de isTubeXOwner.
 */
export async function ownerDeliveryEmail(user: any): Promise<string> {
  if (!isBrandEmail(user?.email)) return String(user.email).trim().toLowerCase();
  const principalId = String(user?.app_metadata?.tubex_principal_user_id || "").trim();
  if (principalId) {
    try {
      const { data } = await supabaseAdmin.auth.admin.getUserById(principalId);
      if (data?.user && !isBrandEmail(data.user.email) && await isOwnerIdentity(data.user)) return String(data.user.email).trim().toLowerCase();
    } catch {}
  }
  return ownerEmails()[0] || "";
}

/** Owner pela identidade direta: ids/e-mails configurados, role do app_metadata ou linha owner em users. */
export async function isOwnerIdentity(user: any): Promise<boolean> {
  if (!user?.id) return false;
  if (OWNER_USER_IDS.has(String(user.id))) return true;

  const appRole = String(user.app_metadata?.role || user.app_metadata?.user_role || "").toLowerCase();
  if (OWNER_ROLES.has(appRole)) return true;

  const emails = new Set<string>();
  if (user.email) emails.add(String(user.email).trim().toLowerCase());
  for (const identity of user.identities || []) {
    const email = identity?.identity_data?.email || identity?.email;
    if (email) emails.add(String(email).trim().toLowerCase());
  }
  // [owner 2026-12-04] Só a identidade direta conta. tubex_plan_emails NÃO entra aqui: também é
  // gravado pelo "assinei com outro e-mail" (plan-link). O canal de marca do owner passa por
  // ownerViaPrincipalLink.
  if ([...emails].some(email => OWNER_EMAILS.has(email))) return true;

  try {
    const byId = await supabaseAdmin.from("users").select("*").eq("id", user.id).maybeSingle();
    if (rowIsOwner(byId.data)) return true;
  } catch {}

  for (const email of emails) {
    try {
      const byEmail = await supabaseAdmin.from("users").select("*").ilike("email", email.replace(/[\\%_]/g, ch => `\\${ch}`)).limit(10);
      if ((byEmail.data || []).some(rowIsOwner)) return true;
    } catch {}
  }
  return false;
}
