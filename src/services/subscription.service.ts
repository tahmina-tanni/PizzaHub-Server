import { Types } from "mongoose";
import { z } from "zod";
import {
  FREE_ACTIVE_ITEM_LIMIT,
  type SubscriptionPlan,
  type TransactionStatus,
  type TransactionType,
} from "../config/constants.js";
import { env } from "../config/env.js";
import { AppError } from "../lib/errors.js";
import {
  getStripeCheckoutConfig,
  getStripeClient,
  isStripeConfigured,
} from "../lib/stripe.js";
import { TransactionModel } from "../models/transaction.model.js";
import { UserModel } from "../models/user.model.js";
import {
  getActiveItemCount,
  isPremiumVendor,
  syncExpiredVendorSubscription,
} from "./vendor-limit.service.js";

export const PREMIUM_ONE_TIME_PERIOD_DAYS = 30;
const PENDING_CHECKOUT_WINDOW_MS = 30 * 60 * 1000;

const ZERO_DECIMAL_CURRENCIES = new Set([
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "ugx",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
]);

const activeCheckoutVendors = new Set<string>();

export const cancelPendingCheckoutSchema = z.object({
  sessionId: z.string().trim().min(1, "A valid checkout session id is required."),
});

export interface VendorTransactionSummary {
  id: string;
  type: TransactionType;
  plan: SubscriptionPlan;
  amount: number;
  currency: string;
  status: TransactionStatus;
  stripeSessionId: string | null;
  stripePaymentIntentId: string | null;
  paidAt: string | null;
  createdAt: string;
}

export interface PremiumPriceSummary {
  amount: number;
  currency: string;
  mode: "subscription" | "payment";
  interval: string | null;
  periodDays: number;
}

export interface VendorSubscriptionResponse {
  plan: {
    subscriptionPlan: SubscriptionPlan;
    subscriptionExpiresAt: string | null;
    isPremium: boolean;
    activeLimit: number | null;
    activeItemCount: number;
  };
  checkoutConfigured: boolean;
  hasPendingCheckout: boolean;
  premiumPrice: PremiumPriceSummary | null;
  transactions: VendorTransactionSummary[];
}

export interface CreateCheckoutSessionResult {
  checkoutUrl: string;
  sessionId: string;
  mode: "subscription" | "payment";
  amount: number;
  currency: string;
  plan: "premium";
}

export function fromStripeMinorUnit(unitAmount: number, currency: string): number {
  if (ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase())) {
    return unitAmount;
  }
  return Math.round((unitAmount / 100) * 100) / 100;
}

function buildCheckoutRedirectUrls(): { successUrl: string; cancelUrl: string } {
  const baseUrl = env.CLIENT_URL.replace(/\/+$/, "");
  return {
    successUrl: `${baseUrl}/dashboard/vendor/subscription/success?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${baseUrl}/dashboard/vendor/subscription/cancel?session_id={CHECKOUT_SESSION_ID}`,
  };
}

function resolvePriceSummary(price: {
  active?: boolean;
  type?: string;
  unit_amount: number | null;
  currency: string;
  recurring?: { interval?: string } | null;
}): PremiumPriceSummary {
  if (price.active === false) {
    throw new AppError(
      503,
      "STRIPE_PRICE_INACTIVE",
      "The configured Premium subscription price is currently inactive.",
    );
  }
  if (typeof price.unit_amount !== "number" || price.unit_amount <= 0 || !price.currency) {
    throw new AppError(
      503,
      "STRIPE_PRICE_INVALID",
      "The configured Premium subscription price does not have a valid positive amount.",
    );
  }

  const mode = price.type === "recurring" ? "subscription" : "payment";
  const currency = price.currency.toUpperCase();

  return {
    amount: fromStripeMinorUnit(price.unit_amount, currency),
    currency,
    mode,
    interval: mode === "subscription" ? (price.recurring?.interval ?? "month") : null,
    periodDays: PREMIUM_ONE_TIME_PERIOD_DAYS,
  };
}

export async function getVendorSubscriptionDetails(
  vendorId: string,
): Promise<VendorSubscriptionResponse> {
  await syncExpiredVendorSubscription(vendorId);

  const vendorObjectId = new Types.ObjectId(vendorId);
  const [vendor, activeItemCount, transactions] = await Promise.all([
    UserModel.findOne({ _id: vendorObjectId, role: "vendor" })
      .select("role isBlocked subscriptionPlan subscriptionExpiresAt")
      .lean(),
    getActiveItemCount(vendorObjectId),
    TransactionModel.find({ vendorId: vendorObjectId })
      .sort({ createdAt: -1, _id: -1 })
      .limit(25)
      .lean(),
  ]);

  if (!vendor) {
    throw new AppError(404, "VENDOR_NOT_FOUND", "The vendor account was not found.");
  }
  if (vendor.isBlocked) {
    throw new AppError(403, "VENDOR_BLOCKED", "This vendor account is blocked.");
  }

  const isPremium = isPremiumVendor({
    role: "vendor",
    isBlocked: Boolean(vendor.isBlocked),
    subscriptionPlan: vendor.subscriptionPlan ?? "free",
    subscriptionExpiresAt: vendor.subscriptionExpiresAt ?? null,
  });

  const checkoutConfigured =
    isStripeConfigured() && Boolean(env.STRIPE_PREMIUM_PRICE_ID?.trim());

  let premiumPrice: PremiumPriceSummary | null = null;
  if (checkoutConfigured && env.STRIPE_PREMIUM_PRICE_ID) {
    try {
      const stripe = getStripeClient();
      const price = await stripe.prices.retrieve(env.STRIPE_PREMIUM_PRICE_ID);
      if (!("deleted" in price && price.deleted)) {
        premiumPrice = resolvePriceSummary(price);
      }
    } catch {
      premiumPrice = null;
    }
  }

  const pendingCutoff = Date.now() - PENDING_CHECKOUT_WINDOW_MS;
  const hasPendingCheckout = transactions.some(
    (tx) => tx.status === "pending" && tx.createdAt.getTime() >= pendingCutoff,
  );

  return {
    plan: {
      subscriptionPlan: vendor.subscriptionPlan ?? "free",
      subscriptionExpiresAt: vendor.subscriptionExpiresAt
        ? new Date(vendor.subscriptionExpiresAt).toISOString()
        : null,
      isPremium,
      activeLimit: isPremium ? null : FREE_ACTIVE_ITEM_LIMIT,
      activeItemCount,
    },
    checkoutConfigured,
    hasPendingCheckout,
    premiumPrice,
    transactions: transactions.map((tx) => ({
      id: String(tx._id),
      type: tx.type,
      plan: tx.plan,
      amount: tx.amount,
      currency: tx.currency,
      status: tx.status,
      stripeSessionId: tx.stripeSessionId ?? null,
      stripePaymentIntentId: tx.stripePaymentIntentId ?? null,
      paidAt: tx.paidAt ? new Date(tx.paidAt).toISOString() : null,
      createdAt: new Date(tx.createdAt).toISOString(),
    })),
  };
}

export async function createVendorCheckoutSession(
  vendorId: string,
): Promise<CreateCheckoutSessionResult> {
  const config = getStripeCheckoutConfig();
  const stripe = getStripeClient(config.secretKey);

  if (activeCheckoutVendors.has(vendorId)) {
    throw new AppError(
      409,
      "PENDING_CHECKOUT_EXISTS",
      "A subscription checkout request is already being processed.",
    );
  }

  activeCheckoutVendors.add(vendorId);

  try {
    await syncExpiredVendorSubscription(vendorId);

    const vendorObjectId = new Types.ObjectId(vendorId);
    const vendor = await UserModel.findOne({ _id: vendorObjectId, role: "vendor" })
      .select("email role isBlocked subscriptionPlan subscriptionExpiresAt stripeCustomerId")
      .lean();

    if (!vendor) {
      throw new AppError(404, "VENDOR_NOT_FOUND", "The vendor account was not found.");
    }
    if (vendor.isBlocked) {
      throw new AppError(403, "VENDOR_BLOCKED", "This vendor account is blocked.");
    }

    if (
      isPremiumVendor({
        role: "vendor",
        isBlocked: Boolean(vendor.isBlocked),
        subscriptionPlan: vendor.subscriptionPlan ?? "free",
        subscriptionExpiresAt: vendor.subscriptionExpiresAt ?? null,
      })
    ) {
      throw new AppError(
        409,
        "ALREADY_PREMIUM",
        "Your vendor account already has an active Premium subscription.",
      );
    }

    const pendingCutoff = new Date(Date.now() - PENDING_CHECKOUT_WINDOW_MS);
    const existingPending = await TransactionModel.findOne({
      vendorId: vendorObjectId,
      status: "pending",
      createdAt: { $gte: pendingCutoff },
    })
      .sort({ createdAt: -1 })
      .lean();

    if (existingPending) {
      let stillOpen = true;
      if (existingPending.stripeSessionId && typeof stripe.checkout?.sessions?.retrieve === "function") {
        try {
          const existingSession = await stripe.checkout.sessions.retrieve(
            existingPending.stripeSessionId,
          );
          if (existingSession.status === "expired") {
            await TransactionModel.updateOne(
              { _id: existingPending._id, status: "pending" },
              { $set: { status: "failed" } },
            );
            stillOpen = false;
          }
        } catch {
          stillOpen = true;
        }
      }

      if (stillOpen) {
        throw new AppError(
          409,
          "PENDING_CHECKOUT_EXISTS",
          "A subscription checkout session is already pending. Complete or cancel it before starting another.",
        );
      }
    }

    const price = await stripe.prices.retrieve(config.premiumPriceId);
    if ("deleted" in price && price.deleted) {
      throw new AppError(
        503,
        "STRIPE_PRICE_INVALID",
        "The configured Premium subscription price is no longer available.",
      );
    }
    const priceSummary = resolvePriceSummary(price);
    const { successUrl, cancelUrl } = buildCheckoutRedirectUrls();

    const session = await stripe.checkout.sessions.create({
      mode: priceSummary.mode,
      line_items: [{ price: config.premiumPriceId, quantity: 1 }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: vendorId,
      ...(vendor.stripeCustomerId
        ? { customer: vendor.stripeCustomerId }
        : { customer_email: vendor.email }),
      metadata: {
        vendorId,
        plan: "premium",
        checkoutMode: priceSummary.mode,
        periodDays: String(PREMIUM_ONE_TIME_PERIOD_DAYS),
      },
    });

    if (!session.id || !session.url) {
      throw new AppError(
        502,
        "STRIPE_SESSION_FAILED",
        "Stripe did not return a valid Checkout Session URL.",
      );
    }

    await TransactionModel.create({
      vendorId: vendorObjectId,
      type: "subscription",
      plan: "premium",
      amount: priceSummary.amount,
      currency: priceSummary.currency,
      status: "pending",
      stripeSessionId: session.id,
      stripePaymentIntentId:
        typeof session.payment_intent === "string" ? session.payment_intent : null,
      stripeSubscriptionId:
        typeof session.subscription === "string" ? session.subscription : null,
    });

    return {
      checkoutUrl: session.url,
      sessionId: session.id,
      mode: priceSummary.mode,
      amount: priceSummary.amount,
      currency: priceSummary.currency,
      plan: "premium",
    };
  } finally {
    activeCheckoutVendors.delete(vendorId);
  }
}

export async function cancelPendingCheckoutSession(
  vendorId: string,
  sessionId: string,
): Promise<{ cancelled: boolean }> {
  const vendorObjectId = new Types.ObjectId(vendorId);
  const transaction = await TransactionModel.findOne({
    vendorId: vendorObjectId,
    stripeSessionId: sessionId,
  });

  if (!transaction) {
    throw new AppError(404, "TRANSACTION_NOT_FOUND", "Checkout session was not found.");
  }

  if (transaction.status !== "pending") {
    return { cancelled: false };
  }

  if (isStripeConfigured() && typeof getStripeClient().checkout?.sessions?.expire === "function") {
    try {
      await getStripeClient().checkout.sessions.expire(sessionId);
    } catch {
      // Ignore already-expired or test sessions; DB status still closes the pending attempt.
    }
  }

  const updated = await TransactionModel.updateOne(
    { _id: transaction._id, vendorId: vendorObjectId, status: "pending" },
    { $set: { status: "failed" } },
  );

  return { cancelled: updated.modifiedCount > 0 };
}
