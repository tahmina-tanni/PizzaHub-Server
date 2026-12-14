import mongoose, { isValidObjectId, Types } from "mongoose";
import type Stripe from "stripe";
import { AppError } from "../lib/errors.js";
import { getStripeClient, getStripeWebhookSecret } from "../lib/stripe.js";
import { TransactionModel } from "../models/transaction.model.js";
import { UserModel } from "../models/user.model.js";
import {
  fromStripeMinorUnit,
  PREMIUM_ONE_TIME_PERIOD_DAYS,
} from "./subscription.service.js";
import { enforceFreeLimitInSession } from "./vendor-limit.service.js";

export interface WebhookProcessResult {
  received: true;
  eventId: string;
  eventType: string;
  handled: boolean;
  duplicate?: boolean;
  ignoredReason?: string;
}

function getIdFromExpandable(
  value: string | { id: string } | null | undefined,
): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  return typeof value.id === "string" ? value.id : null;
}

function extractSubscriptionPeriodEnd(subscription: unknown): number | null {
  if (!subscription || typeof subscription !== "object") return null;
  const sub = subscription as {
    current_period_end?: number;
    items?: { data?: Array<{ current_period_end?: number }> };
  };
  if (typeof sub.current_period_end === "number" && sub.current_period_end > 0) {
    return sub.current_period_end;
  }
  const itemEnd = sub.items?.data?.[0]?.current_period_end;
  return typeof itemEnd === "number" && itemEnd > 0 ? itemEnd : null;
}

function extractInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const fromParent = getIdFromExpandable(
    invoice.parent?.subscription_details?.subscription as
      | string
      | { id: string }
      | null
      | undefined,
  );
  if (fromParent) return fromParent;

  const legacySub = (invoice as { subscription?: string | { id: string } | null })
    .subscription;
  return getIdFromExpandable(legacySub);
}

function extractInvoicePaymentIntentId(invoice: Stripe.Invoice): string | null {
  const legacy = (invoice as { payment_intent?: string | { id: string } | null })
    .payment_intent;
  return getIdFromExpandable(legacy);
}

function fallbackThirtyDaysFromNow(): Date {
  return new Date(Date.now() + PREMIUM_ONE_TIME_PERIOD_DAYS * 86_400_000);
}

async function resolveSessionExpiry(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  subscriptionId: string | null,
): Promise<Date> {
  if (
    session.mode === "subscription" &&
    subscriptionId &&
    typeof stripe.subscriptions?.retrieve === "function"
  ) {
    try {
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      const periodEnd = extractSubscriptionPeriodEnd(sub);
      if (periodEnd) {
        return new Date(periodEnd * 1000);
      }
    } catch {
      // Fall back to standard 30-day period if Stripe subscription lookup fails.
    }
  }

  return fallbackThirtyDaysFromNow();
}

async function handleCheckoutPaid(
  stripe: Stripe,
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
): Promise<WebhookProcessResult> {
  if (session.payment_status !== "paid") {
    return {
      received: true,
      eventId: event.id,
      eventType: event.type,
      handled: false,
      ignoredReason: "payment_not_paid",
    };
  }

  const vendorId = session.metadata?.vendorId ?? session.client_reference_id ?? "";
  const requestedPlan = session.metadata?.plan;
  if (!isValidObjectId(vendorId) || (requestedPlan && requestedPlan !== "premium")) {
    return {
      received: true,
      eventId: event.id,
      eventType: event.type,
      handled: false,
      ignoredReason: "invalid_metadata",
    };
  }

  const subscriptionId = getIdFromExpandable(
    session.subscription as string | { id: string } | null | undefined,
  );
  const paymentIntentId = getIdFromExpandable(
    session.payment_intent as string | { id: string } | null | undefined,
  );
  const customerId = getIdFromExpandable(
    session.customer as string | { id: string } | null | undefined,
  );

  const expiresAt = await resolveSessionExpiry(stripe, session, subscriptionId);
  const dbSession = await mongoose.startSession();
  let result: WebhookProcessResult = {
    received: true,
    eventId: event.id,
    eventType: event.type,
    handled: true,
  };

  try {
    await dbSession.withTransaction(async () => {
      const seenEvent = await TransactionModel.findOne({ stripeEventId: event.id })
        .session(dbSession)
        .select("_id")
        .lean();
      if (seenEvent) {
        result = {
          received: true,
          eventId: event.id,
          eventType: event.type,
          handled: true,
          duplicate: true,
        };
        return;
      }

      const existingTx = await TransactionModel.findOne({ stripeSessionId: session.id }).session(
        dbSession,
      );

      if (existingTx && (existingTx.status === "succeeded" || existingTx.status === "refunded")) {
        result = {
          received: true,
          eventId: event.id,
          eventType: event.type,
          handled: true,
          duplicate: true,
        };
        return;
      }

      const vendorObjectId = new Types.ObjectId(vendorId);
      const vendor = await UserModel.findOne({ _id: vendorObjectId }).session(dbSession);
      if (!vendor || vendor.role !== "vendor") {
        result = {
          received: true,
          eventId: event.id,
          eventType: event.type,
          handled: false,
          ignoredReason: "non_vendor_account",
        };
        return;
      }

      if (existingTx && String(existingTx.vendorId) !== vendorId) {
        result = {
          received: true,
          eventId: event.id,
          eventType: event.type,
          handled: false,
          ignoredReason: "vendor_mismatch",
        };
        return;
      }

      const currency = (session.currency ?? existingTx?.currency ?? "BDT").toUpperCase();
      const amount =
        typeof session.amount_total === "number"
          ? fromStripeMinorUnit(session.amount_total, currency)
          : (existingTx?.amount ?? 0);
      const paidAt = new Date();

      if (existingTx) {
        existingTx.status = "succeeded";
        existingTx.amount = amount;
        existingTx.currency = currency;
        existingTx.stripePaymentIntentId = paymentIntentId ?? existingTx.stripePaymentIntentId;
        existingTx.stripeSubscriptionId = subscriptionId ?? existingTx.stripeSubscriptionId ?? null;
        existingTx.stripeEventId = event.id;
        existingTx.paidAt = paidAt;
        await existingTx.save({ session: dbSession });
      } else {
        await TransactionModel.create(
          [
            {
              vendorId: vendorObjectId,
              type: "subscription",
              plan: "premium",
              amount,
              currency,
              status: "succeeded",
              stripeSessionId: session.id,
              stripePaymentIntentId: paymentIntentId,
              stripeSubscriptionId: subscriptionId,
              stripeEventId: event.id,
              paidAt,
            },
          ],
          { session: dbSession },
        );
      }

      await UserModel.updateOne(
        { _id: vendorObjectId, role: "vendor" },
        {
          $set: {
            subscriptionPlan: "premium",
            subscriptionExpiresAt: expiresAt,
            ...(customerId ? { stripeCustomerId: customerId } : {}),
            ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
          },
        },
        { session: dbSession },
      );
    });
  } finally {
    await dbSession.endSession();
  }

  return result;
}

async function handleCheckoutFailedOrExpired(
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
): Promise<WebhookProcessResult> {
  const dbSession = await mongoose.startSession();
  let duplicate = false;

  try {
    await dbSession.withTransaction(async () => {
      const seenEvent = await TransactionModel.findOne({ stripeEventId: event.id })
        .session(dbSession)
        .select("_id")
        .lean();
      if (seenEvent) {
        duplicate = true;
        return;
      }

      // Never overwrite a succeeded or refunded transaction to failed.
      await TransactionModel.updateOne(
        { stripeSessionId: session.id, status: "pending" },
        { $set: { status: "failed", stripeEventId: event.id } },
        { session: dbSession },
      );
    });
  } finally {
    await dbSession.endSession();
  }

  return {
    received: true,
    eventId: event.id,
    eventType: event.type,
    handled: true,
    ...(duplicate ? { duplicate: true } : {}),
  };
}

async function handleInvoicePaid(
  stripe: Stripe,
  event: Stripe.Event,
  invoice: Stripe.Invoice,
): Promise<WebhookProcessResult> {
  const subscriptionId = extractInvoiceSubscriptionId(invoice);
  if (!subscriptionId) {
    return {
      received: true,
      eventId: event.id,
      eventType: event.type,
      handled: false,
      ignoredReason: "no_subscription_on_invoice",
    };
  }

  // Initial checkout invoices are fulfilled by checkout.session.completed; skip
  // billing_reason="subscription_create" unless no succeeded tx exists yet.
  const billingReason = invoice.billing_reason ?? null;
  let expiresAt = fallbackThirtyDaysFromNow();
  if (typeof stripe.subscriptions?.retrieve === "function") {
    try {
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      const periodEnd = extractSubscriptionPeriodEnd(sub);
      if (periodEnd) expiresAt = new Date(periodEnd * 1000);
    } catch {
      // Keep fallback period.
    }
  }

  const dbSession = await mongoose.startSession();
  let result: WebhookProcessResult = {
    received: true,
    eventId: event.id,
    eventType: event.type,
    handled: true,
  };

  try {
    await dbSession.withTransaction(async () => {
      const seenEvent = await TransactionModel.findOne({ stripeEventId: event.id })
        .session(dbSession)
        .select("_id")
        .lean();
      if (seenEvent) {
        result = {
          received: true,
          eventId: event.id,
          eventType: event.type,
          handled: true,
          duplicate: true,
        };
        return;
      }

      const vendor = await UserModel.findOne({
        role: "vendor",
        stripeSubscriptionId: subscriptionId,
      }).session(dbSession);

      if (!vendor) {
        result = {
          received: true,
          eventId: event.id,
          eventType: event.type,
          handled: false,
          ignoredReason: "vendor_not_found_for_subscription",
        };
        return;
      }

      if (billingReason === "subscription_create") {
        const existingInitial = await TransactionModel.findOne({
          vendorId: vendor._id,
          stripeSubscriptionId: subscriptionId,
          status: "succeeded",
        })
          .session(dbSession)
          .select("_id")
          .lean();
        if (existingInitial) {
          result = {
            received: true,
            eventId: event.id,
            eventType: event.type,
            handled: true,
            duplicate: true,
          };
          return;
        }
      }

      const currency = (invoice.currency ?? "BDT").toUpperCase();
      const amount =
        typeof invoice.amount_paid === "number"
          ? fromStripeMinorUnit(invoice.amount_paid, currency)
          : 0;
      const paymentIntentId = extractInvoicePaymentIntentId(invoice);

      await TransactionModel.create(
        [
          {
            vendorId: vendor._id,
            type: "subscription",
            plan: "premium",
            amount,
            currency,
            status: "succeeded",
            stripePaymentIntentId: paymentIntentId,
            stripeSubscriptionId: subscriptionId,
            stripeEventId: event.id,
            paidAt: new Date(),
          },
        ],
        { session: dbSession },
      );

      await UserModel.updateOne(
        { _id: vendor._id, role: "vendor" },
        {
          $set: {
            subscriptionPlan: "premium",
            subscriptionExpiresAt: expiresAt,
            stripeSubscriptionId: subscriptionId,
          },
        },
        { session: dbSession },
      );
    });
  } finally {
    await dbSession.endSession();
  }

  return result;
}

async function handleInvoicePaymentFailed(
  event: Stripe.Event,
  invoice: Stripe.Invoice,
): Promise<WebhookProcessResult> {
  const subscriptionId = extractInvoiceSubscriptionId(invoice);
  if (!subscriptionId) {
    return {
      received: true,
      eventId: event.id,
      eventType: event.type,
      handled: false,
      ignoredReason: "no_subscription_on_invoice",
    };
  }

  const dbSession = await mongoose.startSession();
  let duplicate = false;

  try {
    await dbSession.withTransaction(async () => {
      const seenEvent = await TransactionModel.findOne({ stripeEventId: event.id })
        .session(dbSession)
        .select("_id")
        .lean();
      if (seenEvent) {
        duplicate = true;
        return;
      }

      const vendor = await UserModel.findOne({
        role: "vendor",
        stripeSubscriptionId: subscriptionId,
      })
        .session(dbSession)
        .select("_id")
        .lean();
      if (!vendor) return;

      const currency = (invoice.currency ?? "BDT").toUpperCase();
      const amount =
        typeof invoice.amount_due === "number"
          ? fromStripeMinorUnit(invoice.amount_due, currency)
          : 0;

      await TransactionModel.create(
        [
          {
            vendorId: vendor._id,
            type: "subscription",
            plan: "premium",
            amount,
            currency,
            status: "failed",
            stripePaymentIntentId: extractInvoicePaymentIntentId(invoice),
            stripeSubscriptionId: subscriptionId,
            stripeEventId: event.id,
          },
        ],
        { session: dbSession },
      );
    });
  } finally {
    await dbSession.endSession();
  }

  return {
    received: true,
    eventId: event.id,
    eventType: event.type,
    handled: true,
    ...(duplicate ? { duplicate: true } : {}),
  };
}

async function handleSubscriptionChange(
  event: Stripe.Event,
  subscription: Stripe.Subscription,
): Promise<WebhookProcessResult> {
  const customerId = getIdFromExpandable(
    subscription.customer as string | { id: string } | null | undefined,
  );
  const metadataVendorId = subscription.metadata?.vendorId;

  const dbSession = await mongoose.startSession();
  let handled = false;

  try {
    await dbSession.withTransaction(async () => {
      const filters: Array<Record<string, unknown>> = [{ stripeSubscriptionId: subscription.id }];
      if (customerId) filters.push({ stripeCustomerId: customerId });
      if (metadataVendorId && isValidObjectId(metadataVendorId)) {
        filters.push({ _id: new Types.ObjectId(metadataVendorId) });
      }

      const vendor = await UserModel.findOne({
        role: "vendor",
        $or: filters,
      }).session(dbSession);
      if (!vendor) return;

      handled = true;
      const inactiveStatuses = new Set(["canceled", "unpaid", "incomplete_expired"]);
      const shouldDowngrade =
        event.type === "customer.subscription.deleted" ||
        inactiveStatuses.has(subscription.status);

      if (shouldDowngrade) {
        await UserModel.updateOne(
          { _id: vendor._id, role: "vendor" },
          {
            $set: {
              subscriptionPlan: "free",
              subscriptionExpiresAt: null,
              stripeSubscriptionId: null,
            },
          },
          { session: dbSession },
        );
        await enforceFreeLimitInSession(vendor._id, dbSession);
        return;
      }

      if (subscription.status === "active" || subscription.status === "trialing") {
        const periodEnd = extractSubscriptionPeriodEnd(subscription);
        if (periodEnd) {
          await UserModel.updateOne(
            { _id: vendor._id, role: "vendor" },
            {
              $set: {
                subscriptionPlan: "premium",
                subscriptionExpiresAt: new Date(periodEnd * 1000),
                stripeSubscriptionId: subscription.id,
                ...(customerId ? { stripeCustomerId: customerId } : {}),
              },
            },
            { session: dbSession },
          );
        }
      }
    });
  } finally {
    await dbSession.endSession();
  }

  return {
    received: true,
    eventId: event.id,
    eventType: event.type,
    handled,
    ...(!handled ? { ignoredReason: "vendor_not_found" } : {}),
  };
}

async function handleChargeRefunded(
  event: Stripe.Event,
  charge: Stripe.Charge,
): Promise<WebhookProcessResult> {
  const paymentIntentId = getIdFromExpandable(
    charge.payment_intent as string | { id: string } | null | undefined,
  );
  if (!paymentIntentId) {
    return {
      received: true,
      eventId: event.id,
      eventType: event.type,
      handled: false,
      ignoredReason: "no_payment_intent",
    };
  }

  const dbSession = await mongoose.startSession();
  let handled = false;
  let duplicate = false;

  try {
    await dbSession.withTransaction(async () => {
      const tx = await TransactionModel.findOne({ stripePaymentIntentId: paymentIntentId }).session(
        dbSession,
      );
      if (!tx) return;

      handled = true;
      if (tx.status === "refunded") {
        duplicate = true;
        return;
      }
      if (tx.status !== "succeeded") return;

      tx.status = "refunded";
      await tx.save({ session: dbSession });

      await UserModel.updateOne(
        { _id: tx.vendorId, role: "vendor" },
        {
          $set: {
            subscriptionPlan: "free",
            subscriptionExpiresAt: null,
            stripeSubscriptionId: null,
          },
        },
        { session: dbSession },
      );
      await enforceFreeLimitInSession(tx.vendorId, dbSession);
    });
  } finally {
    await dbSession.endSession();
  }

  return {
    received: true,
    eventId: event.id,
    eventType: event.type,
    handled,
    ...(duplicate ? { duplicate: true } : {}),
  };
}

export async function handleStripeWebhook(
  rawBody: unknown,
  signatureHeader: string | string[] | undefined,
): Promise<WebhookProcessResult> {
  const webhookSecret = getStripeWebhookSecret();
  const stripe = getStripeClient();

  const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!signature || signature.trim().length === 0) {
    throw new AppError(400, "STRIPE_SIGNATURE_MISSING", "Missing stripe-signature header.");
  }
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
    throw new AppError(400, "INVALID_WEBHOOK_PAYLOAD", "Expected a raw JSON webhook body.");
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch {
    throw new AppError(400, "INVALID_STRIPE_SIGNATURE", "Invalid Stripe webhook signature.");
  }

  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return handleCheckoutPaid(stripe, event, event.data.object as Stripe.Checkout.Session);

    case "checkout.session.async_payment_failed":
    case "checkout.session.expired":
      return handleCheckoutFailedOrExpired(event, event.data.object as Stripe.Checkout.Session);

    case "invoice.paid":
    case "invoice.payment_succeeded":
      return handleInvoicePaid(stripe, event, event.data.object as Stripe.Invoice);

    case "invoice.payment_failed":
      return handleInvoicePaymentFailed(event, event.data.object as Stripe.Invoice);

    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return handleSubscriptionChange(event, event.data.object as Stripe.Subscription);

    case "charge.refunded":
      return handleChargeRefunded(event, event.data.object as Stripe.Charge);

    default:
      return {
        received: true,
        eventId: event.id,
        eventType: event.type,
        handled: false,
        ignoredReason: "unhandled_event_type",
      };
  }
}
