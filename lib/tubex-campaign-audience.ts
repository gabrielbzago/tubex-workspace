import { rowIsPaid, STRIPE_LIVE_STATUSES, type StripeSubLite } from "@/lib/tubex-stripe-reconcile";

/**
 * [29/12/2026] Quem é assinante, para as campanhas de e-mail.
 *
 * Antes valia só a coluna `plan` de `users` no mesmo e-mail do login. Ficava de fora quem assinou com
 * outro e-mail (sem conta no site nem instalação com ele) e entrava quem cancelou mas manteve o plano
 * no cadastro. Agora a base são as assinaturas vivas do Stripe, mais as liberações manuais.
 *
 * Cada assinante é UMA pessoa com todos os seus e-mails conhecidos, para receber um e-mail só.
 */
export type PayerRow = { email?: string | null; plan?: string | null; status?: string | null; stripe_customer_id?: string | null; stripe_subscription_id?: string | null };
export type Payer = { primary: string; emails: string[]; since: number };

const norm = (value: unknown) => String(value ?? "").trim().toLowerCase();
export const isTechnicalEmail = (email: string) => /@pages\.plusgoogle\.com$/i.test(email);
export const isMailable = (email: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !isTechnicalEmail(email);

/** `links`: e-mail da conta do site → e-mails de compra confirmados por ela (tubex_plan_emails). */
export function buildPayers(rows: PayerRow[], subs: StripeSubLite[], links: Map<string, string[]>, owners: Set<string>) {
  const parent = new Map<string, string>();
  const find = (key: string): string => {
    if (!parent.has(key)) parent.set(key, key);
    let root = key;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(key, root);
    return root;
  };
  const join = (a: string, b: string) => { parent.set(find(a), find(b)); };

  const live = subs.filter((sub) => STRIPE_LIVE_STATUSES.has(sub.status));
  const customerOfSub = new Map(subs.map((sub) => [sub.id, sub.customer]));
  const knownInStripe = new Set(subs.map((sub) => sub.email).filter(Boolean));
  for (const sub of subs) if (sub.customer && sub.email) join(`c:${sub.customer}`, `e:${sub.email}`);
  const manual: string[] = [];
  for (const row of rows) {
    const email = norm(row.email);
    if (!email) continue;
    const customer = String(row.stripe_customer_id || customerOfSub.get(String(row.stripe_subscription_id || "")) || "");
    if (customer) join(`c:${customer}`, `e:${email}`);
    // Plano pago sem nenhum vínculo com o Stripe: liberação manual.
    else if (!row.stripe_subscription_id && !knownInStripe.has(email) && rowIsPaid(norm(row.plan), norm(row.status))) manual.push(email);
  }
  for (const [email, linked] of links) for (const other of linked) if (!owners.has(other)) join(`e:${email}`, `e:${other}`);

  const members = new Map<string, string[]>();
  for (const key of [...parent.keys()]) if (key.startsWith("e:")) members.set(find(key), [...(members.get(find(key)) || []), key.slice(2)]);
  const payers = new Map<string, Payer>();
  const add = (key: string, preferred: string, since: number) => {
    const root = find(key);
    const emails = [...new Set([preferred, ...(members.get(root) || [])].filter(Boolean))];
    if (emails.some((email) => owners.has(email))) return;
    const current = payers.get(root);
    const primary = current?.primary || (isMailable(preferred) ? preferred : emails.find(isMailable) || "");
    payers.set(root, { primary, emails: [...new Set([...(current?.emails || []), ...emails])], since: Math.min(current?.since ?? Infinity, since) });
  };
  for (const sub of live) add(sub.customer ? `c:${sub.customer}` : `e:${sub.email}`, sub.email, Date.parse(sub.startedAt || "") || Infinity);
  for (const email of manual) add(`e:${email}`, email, Infinity);
  return { payers: [...payers.values()], liveSubscriptions: live.length };
}
