import Stripe from "stripe";

/**
 * [conferência Stripe 2026-12-09]
 * Quem é assinante HOJE se decide pelo Stripe, não só pela linha em `users`.
 *
 * Antes, o painel contava `users.plan` pago + `users.status` válido. Quando o
 * webhook de cancelamento não rebaixava a linha (ele procura só por
 * stripe_subscription_id e o rebaixamento fica no backend), a pessoa continuava
 * contada E com acesso pago. Esta conferência cruza cada conta com as
 * assinaturas do Stripe (por id da assinatura, id do cliente e e-mail) e aponta:
 *  - canceled_keeps_access: cadastro pago/ativo, mas nenhuma assinatura viva no Stripe (RISCO);
 *  - duplicate: a mesma assinatura viva já foi contada em outra conta;
 *  - stripe_not_found: cadastro aponta para uma assinatura/cliente que o Stripe não tem;
 *  - stripe_live_site_free: paga no Stripe, mas o cadastro está Free (sem acesso);
 *  - multiple_live: mais de uma assinatura viva para a mesma pessoa (cobrança dupla);
 *  - manual: plano pago sem nenhum vínculo com o Stripe (ex.: liberação manual).
 */

export const STRIPE_LIVE_STATUSES = new Set(["active", "trialing", "past_due"]);
const PAID_PLANS = new Set(["start", "member", "pro", "expert", "legend", "corporate"]);
const VALID_ROW_STATUSES = new Set(["active", "approved", "trialing", "past_due"]);

export type StripeSubLite = {
  id: string; customer: string; email: string; status: string; startedAt: string | null;
  cancelAtPeriodEnd: boolean; cancelAt: string | null; canceledAt: string | null; endedAt: string | null;
  periodEnd: string | null; planHint: string | null;
};

export type StripeFetch = { subs: StripeSubLite[]; ok: boolean; complete: boolean };

const toIso = (sec: any) => Number(sec) > 0 ? new Date(Number(sec) * 1000).toISOString() : null;
const lower = (v: any) => String(v ?? "").trim().toLowerCase();

function planFromPrice(price: any): string | null {
  const text = [price?.metadata?.plan, price?.metadata?.tubex_plan, price?.lookup_key, price?.nickname].map(lower).join(" ");
  for (const plan of ["legend", "expert", "pro", "member", "start"]) if (text.includes(plan)) return plan;
  return null;
}

export async function fetchStripeSubscriptions(budgetMs = 12_000): Promise<StripeFetch> {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return { subs: [], ok: false, complete: false };
  const out: StripeSubLite[] = [];
  const deadline = Date.now() + budgetMs;
  let complete = false;
  try {
    const stripe = new Stripe(key);
    let startingAfter: string | undefined;
    for (let page = 0; page < 40 && Date.now() < deadline; page++) {
      const res: any = await stripe.subscriptions.list({ status: "all", limit: 100, expand: ["data.customer"], ...(startingAfter ? { starting_after: startingAfter } : {}) });
      for (const sub of res.data || []) {
        const customer: any = sub.customer;
        const item: any = sub.items?.data?.[0] || {};
        out.push({
          id: String(sub.id),
          customer: typeof customer === "string" ? customer : String(customer?.id || ""),
          email: typeof customer === "object" && customer ? lower(customer.email) : "",
          status: String(sub.status || ""),
          startedAt: toIso(sub.start_date || sub.created),
          cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
          cancelAt: toIso(sub.cancel_at),
          canceledAt: toIso(sub.canceled_at),
          endedAt: toIso(sub.ended_at),
          periodEnd: toIso(item.current_period_end || sub.current_period_end),
          planHint: planFromPrice(item.price) || lower(sub.metadata?.plan) || null,
        });
      }
      if (!res.has_more || !res.data?.length) { complete = true; break; }
      startingAfter = res.data[res.data.length - 1].id;
    }
    return { subs: out, ok: true, complete };
  } catch (error: any) {
    console.warn("[stripe reconcile] Stripe indisponível:", error?.message || error);
    return { subs: out, ok: false, complete: false };
  }
}

export type ReconcileInput = {
  key: string;
  email: string;
  name?: string | null;
  emails: string[];
  rowPlan: string;          // plano cru da linha users (normalizado em minúsculas)
  rowStatus: string;        // status cru da linha users
  stripeSubscriptionId?: string | null;
  stripeCustomerId?: string | null;
  isOwner: boolean;
};

export type ReconcileIssue = "canceled_keeps_access" | "duplicate" | "stripe_not_found" | "stripe_live_site_free" | "multiple_live" | "manual";

export type ReconcileResult = {
  counted: boolean;
  source: "stripe" | "manual" | null;
  issues: ReconcileIssue[];
  rowPaid: boolean;
  liveSubIds: string[];
  candidateStatuses: { id: string; status: string; endedAt: string | null; canceledAt: string | null }[];
  planHint: string | null;
};

export type ReconcileSummary = {
  stripeOk: boolean;
  stripeComplete: boolean;
  stripeLiveByStatus: Record<string, number>;
  stripeLiveTotal: number;
  countedAccounts: number;
  countedFromStripe: number;
  countedManual: number;
  orphanLive: { id: string; email: string; status: string; startedAt: string | null }[];
  issues: { key: string; email: string; name: string | null; issue: ReconcileIssue; rowPlan: string; rowStatus: string; stripe: string; detail: string }[];
};

const ISSUE_TEXT: Record<ReconcileIssue, string> = {
  canceled_keeps_access: "Cadastro continua pago/ativo, mas o Stripe não tem assinatura viva. Cancelamento que manteve o plano: rebaixar no banco.",
  duplicate: "A mesma assinatura do Stripe já é contada em outra conta (cadastro duplicado/outro e-mail).",
  stripe_not_found: "Cadastro aponta para assinatura/cliente que não existe neste Stripe (teste, outra conta Stripe ou apagado).",
  stripe_live_site_free: "Paga no Stripe, mas o cadastro está Free: a pessoa pode estar sem acesso.",
  multiple_live: "Mais de uma assinatura viva no Stripe para a mesma pessoa: possível cobrança dupla.",
  manual: "Plano pago sem nenhum vínculo com o Stripe (liberação manual).",
};

export function issueText(issue: ReconcileIssue) { return ISSUE_TEXT[issue]; }

export function rowIsPaid(rowPlan: string, rowStatus: string, stripeSubscriptionId?: string | null) {
  const plan = lower(rowPlan);
  const status = lower(rowStatus);
  return PAID_PLANS.has(plan) && (VALID_ROW_STATUSES.has(status) || (!status && Boolean(stripeSubscriptionId)));
}

export function reconcileSubscribers(inputs: ReconcileInput[], fetched: StripeFetch) {
  const subs = fetched.subs;
  const byId = new Map(subs.map((s) => [s.id, s]));
  const byCustomer = new Map<string, StripeSubLite[]>();
  const byEmail = new Map<string, StripeSubLite[]>();
  for (const s of subs) {
    if (s.customer) byCustomer.set(s.customer, [...(byCustomer.get(s.customer) || []), s]);
    if (s.email) byEmail.set(s.email, [...(byEmail.get(s.email) || []), s]);
  }
  const candidatesOf = (input: ReconcileInput) => {
    const list = [
      ...(input.stripeSubscriptionId && byId.get(input.stripeSubscriptionId) ? [byId.get(input.stripeSubscriptionId)!] : []),
      ...(input.stripeCustomerId ? byCustomer.get(input.stripeCustomerId) || [] : []),
      ...input.emails.flatMap((e) => byEmail.get(lower(e)) || []),
    ];
    return [...new Map(list.map((s) => [s.id, s])).values()];
  };

  // Cada assinatura viva conta UMA vez. Preferência: a conta cujo cadastro aponta
  // para ela, depois a conta com cadastro pago, depois a primeira.
  const prepared = inputs.map((input) => ({ input, candidates: candidatesOf(input), rowPaid: rowIsPaid(input.rowPlan, input.rowStatus, input.stripeSubscriptionId) }));
  const claim = new Map<string, string>();
  const rank = (p: typeof prepared[number], subId: string) => (p.input.stripeSubscriptionId === subId ? 0 : p.rowPaid ? 1 : 2);
  for (const p of [...prepared].filter((p) => !p.input.isOwner)) {
    for (const s of p.candidates) {
      if (!STRIPE_LIVE_STATUSES.has(s.status)) continue;
      const holder = claim.get(s.id);
      const holderP = holder ? prepared.find((x) => x.input.key === holder) : null;
      if (!holderP || rank(p, s.id) < rank(holderP, s.id)) claim.set(s.id, p.input.key);
    }
  }

  const byKey = new Map<string, ReconcileResult>();
  const summary: ReconcileSummary = {
    stripeOk: fetched.ok, stripeComplete: fetched.complete,
    stripeLiveByStatus: {}, stripeLiveTotal: 0, countedAccounts: 0, countedFromStripe: 0, countedManual: 0,
    orphanLive: [], issues: [],
  };
  for (const s of subs) if (STRIPE_LIVE_STATUSES.has(s.status)) {
    summary.stripeLiveByStatus[s.status] = (summary.stripeLiveByStatus[s.status] || 0) + 1;
    summary.stripeLiveTotal++;
  }

  for (const { input, candidates, rowPaid } of prepared) {
    const live = candidates.filter((s) => STRIPE_LIVE_STATUSES.has(s.status));
    const claimed = live.filter((s) => claim.get(s.id) === input.key);
    const linked = Boolean(input.stripeSubscriptionId || input.stripeCustomerId);
    const issues: ReconcileIssue[] = [];
    let counted = false;
    let source: ReconcileResult["source"] = null;
    if (!input.isOwner) {
      if (claimed.length) {
        counted = true; source = "stripe";
        if (!rowPaid) issues.push("stripe_live_site_free");
        if (claimed.length > 1) issues.push("multiple_live");
      } else if (rowPaid) {
        if (live.length) issues.push("duplicate");
        else if (candidates.length) issues.push("canceled_keeps_access");
        else if (linked) issues.push("stripe_not_found");
        else { counted = true; source = "manual"; issues.push("manual"); }
      }
    }
    const result: ReconcileResult = {
      counted, source, issues, rowPaid,
      liveSubIds: claimed.map((s) => s.id),
      candidateStatuses: candidates.map((s) => ({ id: s.id, status: s.status, endedAt: s.endedAt, canceledAt: s.canceledAt })),
      planHint: claimed.find((s) => s.planHint)?.planHint || null,
    };
    byKey.set(input.key, result);
    if (counted) { summary.countedAccounts++; if (source === "manual") summary.countedManual++; else summary.countedFromStripe++; }
    for (const issue of issues) {
      summary.issues.push({
        key: input.key, email: input.email, name: input.name || null, issue,
        rowPlan: input.rowPlan || "free", rowStatus: input.rowStatus || "—",
        stripe: candidates.length ? candidates.map((s) => `${s.id} ${s.status}${s.endedAt ? ` (encerrada ${s.endedAt.slice(0, 10)})` : ""}`).join(", ") : linked ? `cadastro aponta ${input.stripeSubscriptionId || input.stripeCustomerId}` : "sem vínculo",
        detail: ISSUE_TEXT[issue],
      });
    }
  }
  const claimedIds = new Set(claim.keys());
  summary.orphanLive = subs
    .filter((s) => STRIPE_LIVE_STATUSES.has(s.status) && !claimedIds.has(s.id))
    .map((s) => ({ id: s.id, email: s.email, status: s.status, startedAt: s.startedAt }));
  const order: ReconcileIssue[] = ["canceled_keeps_access", "duplicate", "stripe_not_found", "multiple_live", "stripe_live_site_free", "manual"];
  summary.issues.sort((a, b) => order.indexOf(a.issue) - order.indexOf(b.issue));
  return { byKey, summary };
}
