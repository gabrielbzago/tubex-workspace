import Stripe from "stripe";
import { NextResponse } from "next/server";
import { getResendFromEmail } from "@/lib/resend-config";
import { supabaseAdmin } from "@/lib/supabase-admin";
import { findCreditPack } from "@/lib/tubex-ai-packs";
import { effectivePlanFromRow, planRank } from "@/lib/tubex-plan";

export const runtime = "nodejs";

function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY não configurada.");
  return new Stripe(key);
}

async function sendCancellationCompletionEmail(to: string, name: string | null, periodEnd: string | null) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = getResendFromEmail();
  if (!apiKey || !from || !to) {
    console.warn("[TubeX] E-mail final de cancelamento não enviado: variáveis Resend ausentes.");
    return;
  }
  const safeName = String(name || "").replace(/[&<>"]/g, "");
  const date = periodEnd
    ? new Date(periodEnd).toLocaleDateString("pt-BR", { dateStyle: "long", timeZone: "America/Sao_Paulo" })
    : "fim do período contratado";
  const html = `
    <h2>Seu cancelamento TubeX foi concluído</h2>
    <p>Olá${safeName ? `, ${safeName}` : ""}!</p>
    <p>Confirmamos que sua assinatura TubeX foi encerrada. O acesso aos recursos pagos terminou conforme o fim do período já contratado${periodEnd ? ` (${date})` : ""}.</p>
    <p>Não haverá novas renovações desta assinatura.</p>
    <p>Obrigado por ter utilizado o TubeX. Esperamos ter a oportunidade de receber você novamente.</p>
    <p>Equipe TubeX</p>
  `;
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject: "TubeX — cancelamento concluído", html }),
    cache: "no-store",
  });
  if (!response.ok) {
    console.error("[TubeX] Falha ao enviar e-mail final de cancelamento:", response.status, (await response.text().catch(() => "")).slice(0, 300));
  }
}

const PRICE_PLAN_MAP: Record<string, string> = {
  "price_1RpubqAQLcT2SPxrl88SGiAE": "start", // legacy
  "price_1RpucTAQLcT2SPxrSfUnRPUa": "pro",
  "price_1RpudHAQLcT2SPxrJHIJsRHh": "expert",
};

const COMMISSION_RATE = 0.2;

function normalize(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}
function normalizeCode(value: unknown) {
  return String(value ?? "").trim().toUpperCase();
}
function money(value: unknown) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function getInvoiceSubscriptionId(invoice: Stripe.Invoice) {
  const i = invoice as any;
  const candidates = [
    i.parent?.subscription_details?.subscription,
    i.lines?.data?.find((line: any) =>
      Boolean(line?.parent?.subscription_item_details?.subscription)
    )?.parent?.subscription_item_details?.subscription,
    i.subscription,
    i.lines?.data?.[0]?.subscription,
  ];

  return String(candidates.find((value) => value) || "").trim();
}

function getInvoicePriceId(invoice: Stripe.Invoice) {
  const line: any =
    invoice.lines?.data?.find((item: any) => item.price?.type === "recurring") ||
    invoice.lines?.data?.[0];

  return String(
    line?.price?.id || line?.pricing?.price_details?.price || ""
  ).trim();
}

// [fix planos 2026-12-03] Mesma regra do backend (tubex-backend/api/stripe-webhook.js):
// o PREÇO ATUAL da assinatura decide o plano. Antes este webhook lia
// metadata.plan (o checkout grava tubex_plan) e comparava valores antigos
// (29,99), então gravava "free" para quem assinava Pro a R$29,90.
// Quem manda no plano é o webhook do backend; este só usa o plano para criar
// a linha que ainda não existe e para registrar a venda do afiliado.
const KNOWN_PLANS = new Set(["start", "pro", "expert", "legend"]);
const AMOUNT_PLAN_MAP: Record<number, string> = {
  1990: "start", 19900: "start",
  2990: "pro", 2999: "pro", 29900: "pro", 29990: "pro",
  4990: "expert", 4999: "expert", 49900: "expert", 49990: "expert",
  9990: "legend", 99900: "legend",
};
const ENV_PRICE_PLAN_MAP: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const plan of ["start", "pro", "expert", "legend"]) {
    for (const cycle of ["MONTHLY", "ANNUAL"]) {
      for (const key of [`STRIPE_PRICE_${plan.toUpperCase()}_${cycle}`, `STRIPE_LINK_${plan.toUpperCase()}_${cycle}`]) {
        for (const id of String(process.env[key] || "").split(",").map((v) => v.trim())) {
          if (/^price_[A-Za-z0-9]+$/.test(id)) map[id] = plan;
        }
      }
    }
  }
  return map;
})();

function planFromSubscription(subscription: Stripe.Subscription | null | undefined): string | null {
  const price: any = subscription?.items?.data?.[0]?.price || {};
  const priceId = String(price?.id || "");
  if (PRICE_PLAN_MAP[priceId]) return PRICE_PLAN_MAP[priceId];
  if (ENV_PRICE_PLAN_MAP[priceId]) return ENV_PRICE_PLAN_MAP[priceId];
  const product = typeof price?.product === "object" ? price.product : null;
  const metaPlan = normalize(price?.metadata?.tubex_plan || product?.metadata?.tubex_plan);
  if (KNOWN_PLANS.has(metaPlan)) return metaPlan;
  if (String(price?.currency || "").toLowerCase() === "brl") {
    const byAmount = AMOUNT_PLAN_MAP[Number(price?.unit_amount)];
    if (byAmount) return byAmount;
  }
  const subMeta: any = subscription?.metadata || {};
  const subPlan = normalize(subMeta.tubex_plan || subMeta.plan);
  if (KNOWN_PLANS.has(subPlan)) return subPlan;
  return null;
}

async function findUser(customerId: string, email: string) {
  if (customerId) {
    const { data } = await supabaseAdmin
      .from("users")
      .select("id,email,name,plan,status,stripe_customer_id,stripe_subscription_id")
      .eq("stripe_customer_id", customerId)
      .maybeSingle();
    if (data) return data;
  }

  if (email) {
    const { data } = await supabaseAdmin
      .from("users")
      .select("id,email,name,plan,status,stripe_customer_id,stripe_subscription_id")
      .eq("email", email)
      .maybeSingle();
    if (data) return data;
  }

  return null;
}

async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  const subscriptionId = String(session.subscription || "").trim();
  const customerId = String(session.customer || "").trim();
  const email = normalize(
    session.customer_details?.email ||
      session.customer_email ||
      session.metadata?.email ||
      ""
  );

  if (!email) {
    console.warn("⚠️ CHECKOUT SEM E-MAIL:", session.id);
    return;
  }

  const customerName =
    session.customer_details?.name ||
    session.custom_fields?.find((field: any) => field.key === "nome")?.text?.value ||
    email;

  const affiliateCode = normalizeCode(
    session.metadata?.affiliate_code ||
      session.client_reference_id ||
      ""
  );

  let plan = String(session.metadata?.plan || "free").toLowerCase();
  let subscriptionStartedAt = session.created ? new Date(session.created * 1000).toISOString() : new Date().toISOString();

  // Payment Links não carregam necessariamente metadata de plano.
  if (subscriptionId) {
    try {
      const subscription = await getStripe().subscriptions.retrieve(subscriptionId);
      if (subscription.created) subscriptionStartedAt = new Date(subscription.created * 1000).toISOString();
      const priceId = String(subscription.items.data[0]?.price?.id || "");
      const unitAmount = Number(subscription.items.data[0]?.price?.unit_amount || 0) / 100;
      void priceId; void unitAmount;
      plan = planFromSubscription(subscription) || (KNOWN_PLANS.has(plan) ? plan : "free");

      if (affiliateCode) {
        await getStripe().subscriptions.update(subscriptionId, {
          metadata: {
            ...subscription.metadata,
            affiliate_code: affiliateCode,
            plan,
            email,
          },
        });
      }
    } catch (error) {
      console.error("❌ CHECKOUT SUBSCRIPTION UPDATE ERROR:", error);
    }
  }

  // [fix planos 2026-12-03] Cria a linha só se ainda não existir. Plano e
  // status de quem já existe ficam com o webhook do backend (sem disputa).
  const { error: userError } = await supabaseAdmin
    .from("users")
    .upsert(
      {
        email,
        name: customerName,
        plan,
        status: "active",
        stripe_customer_id: customerId || null,
        stripe_subscription_id: subscriptionId || null,
        subscribed_at: subscriptionStartedAt,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "email", ignoreDuplicates: true }
    );

  if (userError) {
    console.error("❌ CHECKOUT USER UPSERT ERROR:", userError);
    return;
  }

  // Linha já existente: só registra a data da assinatura (usada no prazo de
  // reembolso), sem mexer em plano/status.
  if (subscriptionId) {
    await supabaseAdmin
      .from("users")
      .update({ subscribed_at: subscriptionStartedAt })
      .eq("email", email);
  }

  // [fix plano 2026-12-04] Rede de segurança: quem já tinha conta Free e assinou
  // ficava Free se o webhook do backend atrasasse/falhasse (a linha existente era
  // ignorada acima). Aqui só SOBE o plano, nunca rebaixa, e só com o preço da
  // assinatura nova reconhecido — o backend continua dono de downgrade/cancelamento.
  if (subscriptionId && KNOWN_PLANS.has(plan)) {
    try {
      const { data: rows } = await supabaseAdmin
        .from("users")
        .select("id,plan,status")
        .eq("email", email)
        .limit(5);
      for (const row of rows || []) {
        if (planRank(plan) <= planRank(effectivePlanFromRow(row).plan)) continue;
        await supabaseAdmin
          .from("users")
          .update({
            plan,
            status: "active",
            stripe_customer_id: customerId || null,
            stripe_subscription_id: subscriptionId,
            updated_at: new Date().toISOString(),
          })
          .eq("id", row.id);
        console.log("[TubeX webhook] plano elevado no checkout:", { email, from: row.plan, to: plan });
      }
    } catch (error) {
      console.error("❌ CHECKOUT PLAN SAFETY NET:", error);
    }
  }

  if (!affiliateCode || !subscriptionId) return;

  const { data: existingReferral } = await supabaseAdmin
    .from("affiliate_referrals")
    .select("id")
    .eq("stripe_subscription_id", subscriptionId)
    .maybeSingle();

  if (existingReferral) return;

  const { data: affiliate } = await supabaseAdmin
    .from("users")
    .select("id,email,affiliate_code")
    .eq("affiliate_code", affiliateCode)
    .maybeSingle();

  if (!affiliate) {
    console.warn("⚠️ AFILIADO NÃO ENCONTRADO NO CHECKOUT:", affiliateCode);
    return;
  }

  const { error } = await supabaseAdmin.from("affiliate_referrals").insert({
    affiliate_code: affiliateCode,
    referred_email: email,
    referred_name: customerName,
    plan,
    commission: 0,
    stripe_customer_id: customerId || null,
    stripe_subscription_id: subscriptionId,
    status: "active",
    updated_at: new Date().toISOString(),
  });

  if (error) console.error("❌ CHECKOUT REFERRAL ERROR:", error);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCreditPackSession(session: Stripe.Checkout.Session) {
  return session.mode === "payment" && session.metadata?.kind === "ai_credit_pack";
}

/**
 * Pacote de créditos do TubeX AI (compra única). Idempotente: a função
 * grant_tubex_ai_credit_pack grava o session.id com chave única, então
 * reenvios do Stripe ou os dois eventos (completed + async_payment_succeeded)
 * nunca creditam duas vezes.
 */
async function handleCreditPackSession(session: Stripe.Checkout.Session) {
  // Pix/boleto chegam como "unpaid" no completed; o crédito sai no async_payment_succeeded.
  if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
    console.log("ℹ️ PACOTE DE CRÉDITOS AGUARDANDO PAGAMENTO:", session.id, session.payment_status);
    return;
  }

  const pack = findCreditPack(session.metadata?.pack);
  const userId = String(session.metadata?.user_id || "").trim();
  if (!pack || !UUID_RE.test(userId)) {
    console.error("❌ PACOTE DE CRÉDITOS COM METADATA INVÁLIDA:", session.id, session.metadata);
    return;
  }

  const amountCents = Number(session.amount_total ?? 0);
  if (amountCents !== pack.amountCents) {
    // Não bloqueia o crédito (o cliente pagou); só avisa que o Price na Stripe
    // está diferente do catálogo em lib/tubex-ai-packs.ts.
    console.warn("⚠️ VALOR DO PACOTE DIFERENTE DO CATÁLOGO:", { session: session.id, pack: pack.id, amountCents, expected: pack.amountCents });
  }

  const { data, error } = await supabaseAdmin.rpc("grant_tubex_ai_credit_pack", {
    p_session_id: session.id,
    p_payment_intent: String(session.payment_intent || ""),
    p_user_id: userId,
    p_email: normalize(session.customer_details?.email || session.metadata?.email || ""),
    p_pack: pack.id,
    p_credits: pack.credits,
    p_amount_cents: amountCents,
    p_currency: String(session.currency || pack.currency),
  });
  // Erro técnico: lança para o Stripe tentar de novo mais tarde.
  if (error) throw error;

  const row: any = Array.isArray(data) ? data[0] : data;
  console.log(row?.granted ? "✅ CRÉDITOS DE IA ADICIONADOS:" : "ℹ️ PACOTE JÁ CREDITADO:", {
    session: session.id, user: userId, pack: pack.id, balance: row?.pack_balance,
  });
}

async function handleInvoicePaid(invoice: Stripe.Invoice) {
  const customerId = String(invoice.customer || "").trim();
  const subscriptionId = getInvoiceSubscriptionId(invoice);
  if (!subscriptionId) {
    console.warn("⚠️ invoice.paid sem subscription:", invoice.id);
    return;
  }

  const invoiceAny = invoice as any;
  const rawAmountPaid =
    Number(invoiceAny.amount_paid ?? 0) ||
    Number(invoiceAny.total ?? 0) ||
    Number(invoiceAny.subtotal ?? 0);

  const amount = money(rawAmountPaid / 100);
  const priceId = getInvoicePriceId(invoice);

  let subscription: Stripe.Subscription;
  try {
    subscription = await getStripe().subscriptions.retrieve(subscriptionId);
  } catch (error) {
    console.error("❌ SUBSCRIPTION RETRIEVE ERROR:", error);
    throw error;
  }

  const metadata = (subscription.metadata || {}) as Record<string, string>;
  const email = normalize(
    invoiceAny.customer_email ||
      invoiceAny.customer_details?.email ||
      metadata.email ||
      ""
  );

  let user: any = await findUser(customerId, email);

  if (!user && email) {
    const plan = planFromSubscription(subscription) || "free";
    const { data, error } = await supabaseAdmin
      .from("users")
      .upsert(
        {
          email,
          name: invoiceAny.customer_details?.name || email,
          plan,
          status: "active",
          stripe_customer_id: customerId || null,
          stripe_subscription_id: subscriptionId,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "email" }
      )
      .select("id,email,name,plan,status,stripe_customer_id,stripe_subscription_id")
      .single();

    if (error) throw error;
    user = data;
  }

  if (!user) {
    console.error("❌ USUÁRIO NÃO ENCONTRADO:", { invoice: invoice.id, email });
    return;
  }

  const { data: referral, error: referralLookupError } = await supabaseAdmin
    .from("affiliate_referrals")
    .select("*")
    .eq("stripe_subscription_id", subscriptionId)
    .maybeSingle();

  if (referralLookupError) throw referralLookupError;

  const affiliateCode = normalizeCode(
    metadata.affiliate_code || referral?.affiliate_code || ""
  );

  // [fix planos 2026-12-03] Só para registrar a venda do afiliado. Não grava
  // plano/status no usuário: isso é do webhook do backend.
  void priceId;
  const userPlan =
    planFromSubscription(subscription) ||
    (KNOWN_PLANS.has(normalize(referral?.plan)) ? normalize(referral?.plan) : null) ||
    normalize(user.plan) || "free";

  if (!affiliateCode) return;

  // A successful recurring payment reactivates a referral that may have
  // previously entered past_due after a failed invoice.
  await supabaseAdmin
    .from("affiliate_referrals")
    .update({ status: "active", updated_at: new Date().toISOString() })
    .eq("stripe_subscription_id", subscriptionId)
    .neq("status", "canceled");

  const { data: affiliate, error: affiliateError } = await supabaseAdmin
    .from("users")
    .select("id,email,affiliate_code,affiliate_balance")
    .eq("affiliate_code", affiliateCode)
    .maybeSingle();

  if (affiliateError) throw affiliateError;
  if (!affiliate) {
    console.warn("⚠️ AFILIADO NÃO ENCONTRADO:", affiliateCode);
    return;
  }

  // The database function performs the invoice-level idempotency check,
  // inserts the commission and increments the affiliate balance in one
  // PostgreSQL transaction. This is important when Stripe retries or when
  // two billing events arrive close together.
  if (amount <= 0) {
    console.log("ℹ️ INVOICE SEM VALOR DE COBRANÇA:", invoice.id);
    return;
  }

  const commission = money(amount * COMMISSION_RATE);
  const paymentIntent = String(
    invoiceAny.payment_intent ||
      invoiceAny.payments?.data?.[0]?.payment?.payment_intent ||
      ""
  );

  const { data: recorded, error: recordError } = await supabaseAdmin.rpc(
    "record_affiliate_sale",
    {
      p_affiliate_code: affiliateCode,
      p_customer_email: user.email,
      p_customer_name: user.name || user.email || "Cliente",
      p_plan: userPlan,
      p_amount: amount,
      p_commission: commission,
      p_invoice_id: invoice.id,
      p_payment_intent: paymentIntent,
      p_customer_id: customerId,
      p_subscription_id: subscriptionId,
      p_payment_date: new Date().toISOString(),
    }
  );

  if (recordError) {
    console.error("❌ AFFILIATE SALE TRANSACTION ERROR:", recordError);
    throw recordError;
  }

  if (!recorded) {
    console.log("ℹ️ INVOICE JÁ PROCESSADA:", invoice.id);
    return;
  }

  console.log("✅ COMISSÃO REGISTRADA:", {
    invoice: invoice.id,
    affiliate: affiliateCode,
    amount,
    commission,
  });
}

// [conferência Stripe 2026-12-09] Rede de segurança: o rebaixamento era só do webhook do
// backend. Se ele falhasse, o cadastro ficava pago/ativo e a pessoa mantinha o acesso.
// Aqui só mudamos o STATUS (o plano fica como histórico; status inválido = Free em
// effectivePlanFromRow/planoSB) e só quando o cliente não tem outra assinatura viva.
const LIVE_SUB_STATUSES = new Set(["active", "trialing", "past_due"]);
async function revokeAccessIfNoLiveSubscription(subscription: Stripe.Subscription) {
  const stripe = getStripe();
  const customerId = typeof subscription.customer === "string" ? subscription.customer : String((subscription.customer as any)?.id || "");
  const others = customerId
    ? (await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100 })).data
        .filter((s) => s.id !== subscription.id && LIVE_SUB_STATUSES.has(String(s.status)))
    : [];
  if (others.length) return;
  const now = new Date().toISOString();
  const filters = [`stripe_subscription_id.eq.${subscription.id}`, ...(customerId ? [`stripe_customer_id.eq.${customerId}`] : [])].join(",");
  const { data: rows, error } = await supabaseAdmin.from("users").select("id,plan,status,stripe_subscription_id").or(filters);
  if (error) throw error;
  for (const row of rows || []) {
    if (String(row.plan || "").toLowerCase() === "owner") continue;
    if (!["active", "approved", "trialing", "past_due"].includes(String(row.status || "").toLowerCase())) continue;
    // A linha aponta para outra assinatura ainda viva (outro cliente Stripe): não mexe.
    const ownSub = String(row.stripe_subscription_id || "");
    if (ownSub && ownSub !== subscription.id) {
      const own = await stripe.subscriptions.retrieve(ownSub).catch(() => null);
      if (own && LIVE_SUB_STATUSES.has(String(own.status))) continue;
    }
    const { error: updateError } = await supabaseAdmin.from("users").update({ status: "canceled", updated_at: now }).eq("id", row.id);
    if (updateError) throw updateError;
    console.log("[TubeX] Acesso pago encerrado pelo webhook do site:", { user: row.id, subscription: subscription.id, stripeStatus: subscription.status });
  }
}

async function handleSubscriptionUpdated(subscription: Stripe.Subscription) {
  // Fim de tentativas de cobrança (unpaid) ou assinatura encerrada sem evento deleted.
  if (["canceled", "unpaid", "incomplete_expired"].includes(String(subscription.status))) {
    await revokeAccessIfNoLiveSubscription(subscription);
  }
}

async function handleSubscriptionCanceled(subscription: Stripe.Subscription) {
  const subscriptionId = subscription.id;
  const now = new Date().toISOString();

  const { error: referralError } = await supabaseAdmin
    .from("affiliate_referrals")
    .update({ status: "canceled", updated_at: now })
    .eq("stripe_subscription_id", subscriptionId);

  if (referralError) throw referralError;

  const { error: userError } = await supabaseAdmin
    .from("users")
    // [fix planos 2026-12-03] Plano/status: o webhook do backend decide (ele
    // confere se o cliente tem outra assinatura ativa antes de pôr free).
    .update({
      canceled_at: subscription.ended_at ? new Date(subscription.ended_at * 1000).toISOString() : subscription.canceled_at ? new Date(subscription.canceled_at * 1000).toISOString() : now,
      cancel_reason: subscription.cancellation_details?.reason || null,
      cancel_comment: subscription.cancellation_details?.comment || null,
      updated_at: now,
    })
    .eq("stripe_subscription_id", subscriptionId);

  if (userError) throw userError;

  await revokeAccessIfNoLiveSubscription(subscription);

  // A solicitação só fica concluída quando o Stripe confirma o fim efetivo
  // da assinatura (após o período pago), nunca no simples agendamento.
  const { data: completedRequest, error: cancellationError } = await supabaseAdmin
    .from("cancellation_requests")
    .update({
      status: "completed",
      completed_at: now,
      updated_at: now,
    })
    .eq("stripe_subscription_id", subscriptionId)
    .in("status", ["processing", "scheduled"])
    .select("account_email,account_name,period_end")
    .maybeSingle();

  if (cancellationError) throw cancellationError;
  // O filtro de status torna o envio idempotente: eventos repetidos do Stripe
  // não disparam novamente o e-mail de conclusão.
  if (completedRequest?.account_email) {
    try {
      await sendCancellationCompletionEmail(
        completedRequest.account_email,
        completedRequest.account_name || null,
        completedRequest.period_end || null
      );
    } catch (emailError) {
      console.error("[TubeX] E-mail final de cancelamento falhou:", emailError);
    }
  }
}

async function handlePaymentFailed(invoice: Stripe.Invoice) {
  const invoiceId = invoice.id;
  const customerId = String(invoice.customer || "").trim();

  await supabaseAdmin
    .from("affiliate_sales")
    .update({ status: "failed", updated_at: new Date().toISOString() })
    .eq("stripe_invoice_id", invoiceId);

  if (customerId) {
    await supabaseAdmin
      .from("users")
      .update({ status: "past_due", updated_at: new Date().toISOString() })
      .eq("stripe_customer_id", customerId);

    await supabaseAdmin
      .from("affiliate_referrals")
      .update({ status: "past_due", updated_at: new Date().toISOString() })
      .eq("stripe_customer_id", customerId);
  }
}

async function handleChargeback(dispute: Stripe.Dispute) {
  const paymentIntent = String((dispute as any).payment_intent || "").trim();
  if (!paymentIntent) return;

  const { data: sale, error: saleError } = await supabaseAdmin
    .from("affiliate_sales")
    .select("id,affiliate_code,commission_amount,status")
    .eq("stripe_payment_intent", paymentIntent)
    .maybeSingle();

  if (saleError) throw saleError;
  if (!sale) return;

  if (String(sale.status).toLowerCase() === "chargeback") return;

  const commission = money(sale.commission_amount);

  if (commission > 0) {
    const { data: affiliate } = await supabaseAdmin
      .from("users")
      .select("id,affiliate_balance")
      .eq("affiliate_code", sale.affiliate_code)
      .maybeSingle();

    if (affiliate) {
      const newBalance = money(
        Math.max(0, Number(affiliate.affiliate_balance || 0) - commission)
      );

      await supabaseAdmin
        .from("users")
        .update({
          affiliate_balance: newBalance,
          updated_at: new Date().toISOString(),
        })
        .eq("id", affiliate.id);
    }
  }

  // Preserve the original commission amount for financial history.
  await supabaseAdmin
    .from("affiliate_sales")
    .update({
      status: "chargeback",
      updated_at: new Date().toISOString(),
    })
    .eq("id", sale.id);
}

export async function POST(req: Request) {
  try {
    const body = await req.text();
    const signature = req.headers.get("stripe-signature");
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!signature) {
      return NextResponse.json({ error: "Sem assinatura Stripe" }, { status: 400 });
    }
    if (!webhookSecret) {
      console.error("❌ STRIPE_WEBHOOK_SECRET AUSENTE");
      return NextResponse.json({ error: "Webhook secret missing" }, { status: 500 });
    }

    let event: Stripe.Event;
    try {
      event = getStripe().webhooks.constructEvent(body, signature, webhookSecret);
    } catch (error) {
      console.error("❌ WEBHOOK SIGNATURE ERROR:", error);
      return NextResponse.json({ error: "Invalid webhook signature" }, { status: 400 });
    }

    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;
        // Pacote avulso de créditos nunca mexe no plano/assinatura do usuário.
        if (isCreditPackSession(session)) await handleCreditPackSession(session);
        else await handleCheckoutCompleted(session);
        break;
      }
      case "checkout.session.async_payment_succeeded": {
        const session = event.data.object as Stripe.Checkout.Session;
        if (isCreditPackSession(session)) await handleCreditPackSession(session);
        break;
      }
      // Both event names are handled; DB idempotency prevents double commission.
      case "invoice.paid":
      case "invoice.payment_succeeded":
        await handleInvoicePaid(event.data.object as Stripe.Invoice);
        break;
      case "invoice.payment_failed":
        await handlePaymentFailed(event.data.object as Stripe.Invoice);
        break;
      case "customer.subscription.deleted":
        await handleSubscriptionCanceled(event.data.object as Stripe.Subscription);
        break;
      case "customer.subscription.updated":
        await handleSubscriptionUpdated(event.data.object as Stripe.Subscription);
        break;
      case "charge.dispute.created":
        await handleChargeback(event.data.object as Stripe.Dispute);
        break;
      default:
        break;
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error("🔥 WEBHOOK ERROR:", error);
    // Return non-2xx so Stripe retries transient processing failures.
    return NextResponse.json({ error: "Webhook error" }, { status: 500 });
  }
}
