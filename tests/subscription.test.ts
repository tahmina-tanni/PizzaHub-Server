import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import Stripe from "stripe";
import { createApp } from "../src/app.js";
import { FREE_ACTIVE_ITEM_LIMIT } from "../src/config/constants.js";
import { env } from "../src/config/env.js";
import { resetStripeClientForTests, setStripeClientForTests } from "../src/lib/stripe.js";
import { TransactionModel } from "../src/models/transaction.model.js";
import { UserModel } from "../src/models/user.model.js";
import { clearBusinessData, startTestDatabase, stopTestDatabase } from "./helpers/database.js";
import { createAuthAccount, createMenuItem, futureDate } from "./helpers/accounts.js";

function mockStripeWithPrice(options: {
  price: Record<string, unknown>;
  sessionId?: string;
  sessionUrl?: string;
  existingSessionStatus?: "open" | "expired";
}) {
  const pricesRetrieve = vi.fn().mockResolvedValue(options.price);
  const sessionsCreate = vi.fn().mockResolvedValue({
    id: options.sessionId ?? "cs_test_checkout_1",
    url: options.sessionUrl ?? "https://checkout.stripe.com/c/pay/cs_test_checkout_1",
    payment_intent: null,
    subscription: null,
  });
  const sessionsRetrieve = vi.fn().mockResolvedValue({
    id: options.sessionId ?? "cs_test_checkout_1",
    status: options.existingSessionStatus ?? "open",
  });
  const sessionsExpire = vi.fn().mockResolvedValue({
    id: options.sessionId ?? "cs_test_checkout_1",
    status: "expired",
  });

  const client = {
    prices: { retrieve: pricesRetrieve },
    checkout: {
      sessions: {
        create: sessionsCreate,
        retrieve: sessionsRetrieve,
        expire: sessionsExpire,
      },
    },
  } as unknown as Stripe;

  setStripeClientForTests(client);
  return { pricesRetrieve, sessionsCreate, sessionsRetrieve, sessionsExpire };
}

describe("Stage 3: Vendor subscription & Stripe Checkout API", () => {
  let server: Server;
  const originalSecret = env.STRIPE_SECRET_KEY;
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
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = originalPriceId;
  });

  it("enforces vendor-only RBAC and rejects blocked accounts", async () => {
    const customer = await createAuthAccount(server, { role: "customer" });
    const admin = await createAuthAccount(server, { role: "admin" });
    const blockedVendor = await createAuthAccount(server, {
      role: "vendor",
      isBlocked: true,
    });

    for (const reqSpec of [
      { method: "get" as const, path: "/api/vendor/subscription" },
      { method: "post" as const, path: "/api/vendor/subscription/checkout" },
      {
        method: "post" as const,
        path: "/api/vendor/subscription/checkout/cancel",
        body: { sessionId: "cs_any" },
      },
    ]) {
      await request(server)[reqSpec.method](reqSpec.path).send(reqSpec.body).expect(401);
      await request(server)[reqSpec.method](reqSpec.path)
        .set("Authorization", `Bearer ${customer.token}`)
        .send(reqSpec.body)
        .expect(403);
      await request(server)[reqSpec.method](reqSpec.path)
        .set("Authorization", `Bearer ${admin.token}`)
        .send(reqSpec.body)
        .expect(403);
      await request(server)[reqSpec.method](reqSpec.path)
        .set("Authorization", `Bearer ${blockedVendor.token}`)
        .send(reqSpec.body)
        .expect(403);
    }
  });

  it("returns 503 STRIPE_NOT_CONFIGURED when Stripe env config is missing", async () => {
    const vendor = await createAuthAccount(server, { role: "vendor" });
    (env as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY = undefined;
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = undefined;

    const status = await request(server)
      .get("/api/vendor/subscription")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(200);
    expect(status.body.checkoutConfigured).toBe(false);
    expect(status.body.plan.isPremium).toBe(false);
    expect(status.body.plan.activeLimit).toBe(FREE_ACTIVE_ITEM_LIMIT);

    const checkout = await request(server)
      .post("/api/vendor/subscription/checkout")
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({})
      .expect(503);
    expect(checkout.body.error.code).toBe("STRIPE_NOT_CONFIGURED");
  });

  it("creates a recurring subscription Checkout Session, ignores forged fields, and records a pending transaction", async () => {
    const vendor = await createAuthAccount(server, {
      role: "vendor",
      businessName: "Checkout Kitchen",
    });
    const otherVendor = await createAuthAccount(server, { role: "vendor" });

    (env as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY = "sk_test_mock_secret";
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = "price_premium_monthly";

    const mocks = mockStripeWithPrice({
      price: {
        id: "price_premium_monthly",
        active: true,
        type: "recurring",
        unit_amount: 150000,
        currency: "bdt",
        recurring: { interval: "month" },
      },
      sessionId: "cs_test_recurring_1",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_recurring_1",
    });

    const response = await request(server)
      .post("/api/vendor/subscription/checkout")
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({
        vendorId: otherVendor.id,
        priceId: "price_forged_cheap",
        amount: 1,
        currency: "USD",
        plan: "free",
        role: "admin",
        status: "succeeded",
        successUrl: "https://evil.example.com/steal",
      })
      .expect(201);

    expect(response.body).toEqual({
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_test_recurring_1",
      sessionId: "cs_test_recurring_1",
      mode: "subscription",
      amount: 1500,
      currency: "BDT",
      plan: "premium",
    });
    expect(JSON.stringify(response.body)).not.toContain("sk_test_mock_secret");

    expect(mocks.pricesRetrieve).toHaveBeenCalledWith("price_premium_monthly");
    expect(mocks.sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "subscription",
        line_items: [{ price: "price_premium_monthly", quantity: 1 }],
        client_reference_id: vendor.id,
        customer_email: vendor.email,
        success_url:
          "http://localhost:3000/dashboard/vendor/subscription/success?session_id={CHECKOUT_SESSION_ID}",
        cancel_url:
          "http://localhost:3000/dashboard/vendor/subscription/cancel?session_id={CHECKOUT_SESSION_ID}",
        metadata: expect.objectContaining({
          vendorId: vendor.id,
          plan: "premium",
          checkoutMode: "subscription",
        }),
      }),
    );

    const savedTx = await TransactionModel.findOne({ stripeSessionId: "cs_test_recurring_1" }).lean();
    expect(savedTx).not.toBeNull();
    expect(String(savedTx?.vendorId)).toBe(vendor.id);
    expect(savedTx?.amount).toBe(1500);
    expect(savedTx?.currency).toBe("BDT");
    expect(savedTx?.status).toBe("pending");
    expect(savedTx?.plan).toBe("premium");

    // Checkout creation must never pre-activate Premium before webhook confirmation.
    const dbVendor = await UserModel.findById(vendor.id).lean();
    expect(dbVendor?.subscriptionPlan).toBe("free");
  });

  it("supports one-time Stripe Prices in payment mode with a 30-day period", async () => {
    const vendor = await createAuthAccount(server, { role: "vendor" });
    (env as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY = "sk_test_mock_secret";
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = "price_premium_onetime";

    const mocks = mockStripeWithPrice({
      price: {
        id: "price_premium_onetime",
        active: true,
        type: "one_time",
        unit_amount: 1999,
        currency: "usd",
      },
      sessionId: "cs_test_onetime_1",
      sessionUrl: "https://checkout.stripe.com/c/pay/cs_test_onetime_1",
    });

    const response = await request(server)
      .post("/api/vendor/subscription/checkout")
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({})
      .expect(201);

    expect(response.body).toMatchObject({
      sessionId: "cs_test_onetime_1",
      mode: "payment",
      amount: 19.99,
      currency: "USD",
      plan: "premium",
    });
    expect(mocks.sessionsCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "payment",
        metadata: expect.objectContaining({
          checkoutMode: "payment",
          periodDays: "30",
        }),
      }),
    );
  });

  it("rejects inactive or invalid Stripe prices without creating transactions", async () => {
    const vendor = await createAuthAccount(server, { role: "vendor" });
    (env as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY = "sk_test_mock_secret";
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = "price_inactive";

    mockStripeWithPrice({
      price: {
        id: "price_inactive",
        active: false,
        type: "recurring",
        unit_amount: 150000,
        currency: "bdt",
      },
    });

    const inactiveRes = await request(server)
      .post("/api/vendor/subscription/checkout")
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({})
      .expect(503);
    expect(inactiveRes.body.error.code).toBe("STRIPE_PRICE_INACTIVE");
    expect(await TransactionModel.countDocuments({ vendorId: vendor.id })).toBe(0);
  });

  it("prevents duplicate checkout sessions for active Premium vendors and active pending checkouts", async () => {
    const activePremium = await createAuthAccount(server, {
      role: "vendor",
      plan: "premium",
    });
    await UserModel.updateOne(
      { _id: activePremium.id },
      { $set: { subscriptionExpiresAt: new Date(Date.now() + 7 * 86_400_000) } },
    );

    (env as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY = "sk_test_mock_secret";
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = "price_premium";
    const mocks = mockStripeWithPrice({
      price: {
        id: "price_premium",
        active: true,
        type: "recurring",
        unit_amount: 150000,
        currency: "bdt",
      },
    });

    const alreadyRes = await request(server)
      .post("/api/vendor/subscription/checkout")
      .set("Authorization", `Bearer ${activePremium.token}`)
      .send({})
      .expect(409);
    expect(alreadyRes.body.error.code).toBe("ALREADY_PREMIUM");
    expect(mocks.sessionsCreate).not.toHaveBeenCalled();

    // Free vendor creates one pending session -> second call is blocked -> cancel frees retry.
    const freeVendor = await createAuthAccount(server, { role: "vendor" });
    await request(server)
      .post("/api/vendor/subscription/checkout")
      .set("Authorization", `Bearer ${freeVendor.token}`)
      .send({})
      .expect(201);

    const dupRes = await request(server)
      .post("/api/vendor/subscription/checkout")
      .set("Authorization", `Bearer ${freeVendor.token}`)
      .send({})
      .expect(409);
    expect(dupRes.body.error.code).toBe("PENDING_CHECKOUT_EXISTS");
    expect(mocks.sessionsCreate).toHaveBeenCalledTimes(1);

    await request(server)
      .post("/api/vendor/subscription/checkout/cancel")
      .set("Authorization", `Bearer ${freeVendor.token}`)
      .send({ sessionId: "cs_test_checkout_1" })
      .expect(200);

    // Next attempt creates a fresh session cleanly after cancellation.
    mocks.sessionsCreate.mockResolvedValueOnce({
      id: "cs_test_checkout_2",
      url: "https://checkout.stripe.com/c/pay/cs_test_checkout_2",
      payment_intent: null,
      subscription: null,
    });
    const retryRes = await request(server)
      .post("/api/vendor/subscription/checkout")
      .set("Authorization", `Bearer ${freeVendor.token}`)
      .send({})
      .expect(201);
    expect(retryRes.body.sessionId).toBe("cs_test_checkout_2");
  });

  it("scopes payment history strictly to the authenticated vendor and keeps customer orders Stripe-free", async () => {
    const vendorA = await createAuthAccount(server, { role: "vendor" });
    const vendorB = await createAuthAccount(server, { role: "vendor" });
    const customer = await createAuthAccount(server, { role: "customer" });

    await TransactionModel.create({
      vendorId: vendorA.id,
      plan: "premium",
      amount: 1500,
      currency: "BDT",
      status: "succeeded",
      stripeSessionId: "cs_vendor_a",
      paidAt: new Date(),
    });
    await TransactionModel.create({
      vendorId: vendorB.id,
      plan: "premium",
      amount: 2000,
      currency: "BDT",
      status: "pending",
      stripeSessionId: "cs_vendor_b",
    });

    const resA = await request(server)
      .get("/api/vendor/subscription")
      .set("Authorization", `Bearer ${vendorA.token}`)
      .expect(200);
    expect(resA.body.transactions).toHaveLength(1);
    expect(resA.body.transactions[0].stripeSessionId).toBe("cs_vendor_a");

    // Vendor A cannot cancel Vendor B's checkout session.
    await request(server)
      .post("/api/vendor/subscription/checkout/cancel")
      .set("Authorization", `Bearer ${vendorA.token}`)
      .send({ sessionId: "cs_vendor_b" })
      .expect(404);

    // Customer pizza order remains strictly free of Stripe & transactions.
    (env as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY = undefined;
    (env as { STRIPE_PREMIUM_PRICE_ID?: string }).STRIPE_PREMIUM_PRICE_ID = undefined;
    const item = await createMenuItem(vendorA.id, { name: "Cash On Delivery Pizza" });
    await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(item._id),
        deliveryDate: futureDate(1),
        deliveryAddress: "14 Dhanmondi, Dhaka",
      })
      .expect(201);

    expect(await TransactionModel.countDocuments({})).toBe(2);

    // Admin transactions endpoint remains strictly read-only.
    const admin = await createAuthAccount(server, { role: "admin" });
    await request(server)
      .patch("/api/admin/transactions")
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ status: "succeeded" })
      .expect(404);
  });
});
