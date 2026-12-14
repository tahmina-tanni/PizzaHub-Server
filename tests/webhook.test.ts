import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import Stripe from "stripe";
import { createApp } from "../src/app.js";
import { FREE_ACTIVE_ITEM_LIMIT } from "../src/config/constants.js";
import { env } from "../src/config/env.js";
import { resetStripeClientForTests, setStripeClientForTests } from "../src/lib/stripe.js";
import { MenuItemModel } from "../src/models/menu-item.model.js";
import { TransactionModel } from "../src/models/transaction.model.js";
import { UserModel } from "../src/models/user.model.js";
import { clearBusinessData, startTestDatabase, stopTestDatabase } from "./helpers/database.js";
import { createAuthAccount, createMenuItem } from "./helpers/accounts.js";

const WEBHOOK_SECRET = "whsec_test_pizzahub_signing_secret_12345";

function buildSignedEvent(
  stripe: Stripe,
  event: Record<string, unknown>,
  secret = WEBHOOK_SECRET,
) {
  const payload = JSON.stringify(event);
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
  return { payload, signature };
}

describe("Stage 4: Stripe raw-body webhook verification and lifecycle", () => {
  let server: Server;
  const originalSecret = env.STRIPE_SECRET_KEY;
  const originalWebhookSecret = env.STRIPE_WEBHOOK_SECRET;
  const originalPriceId = env.STRIPE_PREMIUM_PRICE_ID;

  beforeAll(async () => {
    await startTestDatabase();
    const app = createApp();
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test server did not expose a TCP port.");
    }
    process.env.AUTH_JWKS_URL = `http://127.0.0.1:${address.port}/api/auth/jwks`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopTestDatabase();
  });

  beforeEach(async () => {
    await clearBusinessData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetStripeClientForTests();
    (env as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY = originalSecret;
    (env as { STRIPE_WEBHOOK_SECRET?: string }).STRIPE_WEBHOOK_SECRET = originalWebhookSecret;
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = originalPriceId;
  });

  function setupStripeInstance() {
    (env as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY = "sk_test_webhook_mock";
    (env as { STRIPE_WEBHOOK_SECRET?: string }).STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = "price_premium_sub";
    const stripe = new Stripe("sk_test_webhook_mock");
    setStripeClientForTests(stripe);
    return stripe;
  }

  it("rejects unconfigured webhooks (503) and missing, tampered, or invalid signatures (400)", async () => {
    (env as { STRIPE_WEBHOOK_SECRET?: string }).STRIPE_WEBHOOK_SECRET = undefined;
    const unconfigured = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", "t=123,v1=abc")
      .send(JSON.stringify({ id: "evt_unconfigured" }))
      .expect(503);
    expect(unconfigured.body.error.code).toBe("STRIPE_NOT_CONFIGURED");

    const stripe = setupStripeInstance();

    const missingSig = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ id: "evt_nosig" }))
      .expect(400);
    expect(missingSig.body.error.code).toBe("STRIPE_SIGNATURE_MISSING");

    const valid = buildSignedEvent(stripe, {
      id: "evt_tamper_test",
      type: "checkout.session.completed",
      data: { object: { id: "cs_1", payment_status: "paid" } },
    });

    // Wrong signing secret.
    const wrongSig = stripe.webhooks.generateTestHeaderString({
      payload: valid.payload,
      secret: "whsec_wrong_secret",
    });
    const wrongRes = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", wrongSig)
      .send(valid.payload)
      .expect(400);
    expect(wrongRes.body.error.code).toBe("INVALID_STRIPE_SIGNATURE");

    // Tampered raw JSON body against original signature.
    const tamperedPayload = valid.payload.replace("cs_1", "cs_evil");
    const tamperedRes = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", valid.signature)
      .send(tamperedPayload)
      .expect(400);
    expect(tamperedRes.body.error.code).toBe("INVALID_STRIPE_SIGNATURE");
  });

  it("activates Premium only after confirmed paid webhook and unlocks >3 active items idempotently", async () => {
    const stripe = setupStripeInstance();
    const vendor = await createAuthAccount(server, {
      role: "vendor",
      businessName: "Webhook Kitchen",
    });

    // Seed 5 approved items (3 active + 2 inactive because vendor starts Free).
    const items = [];
    for (let index = 0; index < 5; index += 1) {
      items.push(
        await createMenuItem(vendor.id, {
          name: `Menu Pie ${index}`,
          isAvailable: index < FREE_ACTIVE_ITEM_LIMIT,
        }),
      );
    }

    await TransactionModel.create({
      vendorId: vendor.id,
      type: "subscription",
      plan: "premium",
      amount: 1500,
      currency: "BDT",
      status: "pending",
      stripeSessionId: "cs_live_paid_1",
    });

    const periodEndSeconds = Math.floor((Date.now() + 30 * 86_400_000) / 1000);
    vi.spyOn(stripe.subscriptions, "retrieve").mockResolvedValue({
      id: "sub_live_1",
      status: "active",
      items: { data: [{ current_period_end: periodEndSeconds }] },
    } as unknown as Stripe.Response<Stripe.Subscription>);

    // 1) checkout.session.completed with payment_status: "unpaid" MUST NOT activate Premium.
    const unpaidEvent = buildSignedEvent(stripe, {
      id: "evt_unpaid_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_paid_1",
          mode: "subscription",
          payment_status: "unpaid",
          client_reference_id: vendor.id,
          metadata: { vendorId: vendor.id, plan: "premium" },
        },
      },
    });
    const unpaidRes = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", unpaidEvent.signature)
      .send(unpaidEvent.payload)
      .expect(200);
    expect(unpaidRes.body.ignoredReason).toBe("payment_not_paid");

    let dbVendor = await UserModel.findById(vendor.id).lean();
    expect(dbVendor?.subscriptionPlan).toBe("free");

    // 2) Signed paid event activates Premium + marks transaction succeeded.
    const paidEvent = buildSignedEvent(stripe, {
      id: "evt_paid_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_live_paid_1",
          mode: "subscription",
          payment_status: "paid",
          amount_total: 150000,
          currency: "bdt",
          customer: "cus_live_1",
          subscription: "sub_live_1",
          payment_intent: "pi_live_1",
          client_reference_id: vendor.id,
          metadata: { vendorId: vendor.id, plan: "premium" },
        },
      },
    });

    const paidRes = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", paidEvent.signature)
      .send(paidEvent.payload)
      .expect(200);
    expect(paidRes.body.handled).toBe(true);
    expect(paidRes.body.duplicate).toBeUndefined();

    dbVendor = await UserModel.findById(vendor.id).lean();
    expect(dbVendor?.subscriptionPlan).toBe("premium");
    expect(dbVendor?.stripeCustomerId).toBe("cus_live_1");
    expect(dbVendor?.stripeSubscriptionId).toBe("sub_live_1");
    expect(dbVendor?.subscriptionExpiresAt?.getTime()).toBe(periodEndSeconds * 1000);

    // 3) Vendor can now activate 4th and 5th items over HTTP!
    await request(server)
      .patch(`/api/vendor/menu/${items[3]!._id}/availability`)
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({ isAvailable: true })
      .expect(200);
    await request(server)
      .patch(`/api/vendor/menu/${items[4]!._id}/availability`)
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({ isAvailable: true })
      .expect(200);

    expect(
      await MenuItemModel.countDocuments({
        vendorId: vendor.id,
        approvalStatus: "approved",
        isAvailable: true,
      }),
    ).toBe(5);

    // 4) Duplicate webhook delivery (both identical event ID and new event ID for same session)
    //    must be idempotent: zero extra transactions, zero double extension.
    const dupSameEvent = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", paidEvent.signature)
      .send(paidEvent.payload)
      .expect(200);
    expect(dupSameEvent.body.duplicate).toBe(true);

    const dupSessionNewEvt = buildSignedEvent(stripe, {
      id: "evt_paid_duplicate_retry",
      type: "checkout.session.async_payment_succeeded",
      data: {
        object: {
          id: "cs_live_paid_1",
          mode: "subscription",
          payment_status: "paid",
          amount_total: 150000,
          currency: "bdt",
          subscription: "sub_live_1",
          metadata: { vendorId: vendor.id, plan: "premium" },
        },
      },
    });
    const dupRes2 = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", dupSessionNewEvt.signature)
      .send(dupSessionNewEvt.payload)
      .expect(200);
    expect(dupRes2.body.duplicate).toBe(true);

    // Initial invoice.paid (subscription_create) also does not double-count revenue.
    const initialInvoice = buildSignedEvent(stripe, {
      id: "evt_invoice_create_1",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_create_1",
          billing_reason: "subscription_create",
          amount_paid: 150000,
          currency: "bdt",
          parent: { subscription_details: { subscription: "sub_live_1" } },
        },
      },
    });
    const invCreateRes = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", initialInvoice.signature)
      .send(initialInvoice.payload)
      .expect(200);
    expect(invCreateRes.body.duplicate).toBe(true);

    expect(await TransactionModel.countDocuments({ vendorId: vendor.id })).toBe(1);
    const finalTx = await TransactionModel.findOne({ stripeSessionId: "cs_live_paid_1" }).lean();
    expect(finalTx?.status).toBe("succeeded");
    expect(finalTx?.paidAt).not.toBeNull();
  });

  it("handles failed, expired, and non-vendor events safely without activating Premium", async () => {
    const stripe = setupStripeInstance();
    const vendor = await createAuthAccount(server, { role: "vendor" });
    const customer = await createAuthAccount(server, { role: "customer" });

    await TransactionModel.create({
      vendorId: vendor.id,
      plan: "premium",
      amount: 1500,
      currency: "BDT",
      status: "pending",
      stripeSessionId: "cs_expired_1",
    });

    const expiredEvt = buildSignedEvent(stripe, {
      id: "evt_expired_1",
      type: "checkout.session.expired",
      data: { object: { id: "cs_expired_1" } },
    });
    await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", expiredEvt.signature)
      .send(expiredEvt.payload)
      .expect(200);

    const expiredTx = await TransactionModel.findOne({ stripeSessionId: "cs_expired_1" }).lean();
    expect(expiredTx?.status).toBe("failed");
    expect((await UserModel.findById(vendor.id).lean())?.subscriptionPlan).toBe("free");

    // Non-vendor metadata crafted in webhook must never promote a customer to Premium.
    const customerEvt = buildSignedEvent(stripe, {
      id: "evt_nonvendor_1",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_customer_forged",
          mode: "payment",
          payment_status: "paid",
          amount_total: 150000,
          currency: "bdt",
          metadata: { vendorId: customer.id, plan: "premium" },
        },
      },
    });
    const custRes = await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", customerEvt.signature)
      .send(customerEvt.payload)
      .expect(200);
    expect(custRes.body.ignoredReason).toBe("non_vendor_account");
    expect((await UserModel.findById(customer.id).lean())?.subscriptionPlan).toBe("free");
  });

  it("downgrades vendor to Free and trims active items to 3 on subscription cancellation and charge refund", async () => {
    const stripe = setupStripeInstance();

    // Case A: customer.subscription.deleted
    const vendorSub = await createAuthAccount(server, { role: "vendor", plan: "premium" });
    await UserModel.updateOne(
      { _id: vendorSub.id },
      {
        $set: {
          subscriptionExpiresAt: new Date(Date.now() + 20 * 86_400_000),
          stripeCustomerId: "cus_cancel_1",
          stripeSubscriptionId: "sub_cancel_1",
        },
      },
    );
    const subItems = [];
    for (let index = 0; index < 5; index += 1) {
      subItems.push(
        await MenuItemModel.create({
          vendorId: vendorSub.id,
          name: `Cancel Pie ${index}`,
          description: "Test cancellation trim",
          price: 600,
          category: "classic-pizza",
          imageUrl: "https://i.ibb.co/test/pie.jpg",
          approvalStatus: "approved",
          isAvailable: true,
          approvedAt: new Date(Date.UTC(2026, 4, index + 1)),
        }),
      );
    }

    const cancelEvt = buildSignedEvent(stripe, {
      id: "evt_sub_deleted_1",
      type: "customer.subscription.deleted",
      data: {
        object: {
          id: "sub_cancel_1",
          customer: "cus_cancel_1",
          status: "canceled",
        },
      },
    });
    await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", cancelEvt.signature)
      .send(cancelEvt.payload)
      .expect(200);

    const updatedSubVendor = await UserModel.findById(vendorSub.id).lean();
    expect(updatedSubVendor?.subscriptionPlan).toBe("free");
    expect(updatedSubVendor?.subscriptionExpiresAt).toBeNull();
    expect(updatedSubVendor?.stripeSubscriptionId).toBeNull();
    expect(
      await MenuItemModel.countDocuments({ vendorId: vendorSub.id, isAvailable: true }),
    ).toBe(FREE_ACTIVE_ITEM_LIMIT);

    // Case B: charge.refunded marks succeeded transaction refunded and trims items to 3.
    const vendorRefund = await createAuthAccount(server, { role: "vendor", plan: "premium" });
    await UserModel.updateOne(
      { _id: vendorRefund.id },
      { $set: { subscriptionExpiresAt: new Date(Date.now() + 20 * 86_400_000) } },
    );
    for (let index = 0; index < 4; index += 1) {
      await MenuItemModel.create({
        vendorId: vendorRefund.id,
        name: `Refund Pie ${index}`,
        description: "Test refund trim",
        price: 700,
        category: "classic-pizza",
        imageUrl: "https://i.ibb.co/test/pie.jpg",
        approvalStatus: "approved",
        isAvailable: true,
        approvedAt: new Date(Date.UTC(2026, 5, index + 1)),
      });
    }
    await TransactionModel.create({
      vendorId: vendorRefund.id,
      plan: "premium",
      amount: 1500,
      currency: "BDT",
      status: "succeeded",
      stripeSessionId: "cs_refund_1",
      stripePaymentIntentId: "pi_refund_1",
      paidAt: new Date(),
    });

    const refundEvt = buildSignedEvent(stripe, {
      id: "evt_refund_1",
      type: "charge.refunded",
      data: {
        object: {
          id: "ch_refund_1",
          payment_intent: "pi_refund_1",
          amount: 150000,
          amount_refunded: 150000,
        },
      },
    });
    await request(server)
      .post("/api/webhooks/stripe")
      .set("Content-Type", "application/json")
      .set("stripe-signature", refundEvt.signature)
      .send(refundEvt.payload)
      .expect(200);

    const refundedTx = await TransactionModel.findOne({ stripeSessionId: "cs_refund_1" }).lean();
    expect(refundedTx?.status).toBe("refunded");
    expect((await UserModel.findById(vendorRefund.id).lean())?.subscriptionPlan).toBe("free");
    expect(
      await MenuItemModel.countDocuments({ vendorId: vendorRefund.id, isAvailable: true }),
    ).toBe(FREE_ACTIVE_ITEM_LIMIT);
  });
});
