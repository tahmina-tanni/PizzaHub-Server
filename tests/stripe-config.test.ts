import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Types } from "mongoose";
import Stripe from "stripe";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config/env.js";
import { AppError } from "../src/lib/errors.js";
import {
  getStripeCheckoutConfig,
  getStripeClient,
  getStripeWebhookSecret,
  isStripeConfigured,
  resetStripeClientForTests,
  setStripeClientForTests,
} from "../src/lib/stripe.js";
import { TransactionModel } from "../src/models/transaction.model.js";
import { UserModel } from "../src/models/user.model.js";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/database.js";

const BASE_ENV = {
  NODE_ENV: "test",
  PORT: "5999",
  CLIENT_URL: "http://localhost:3000",
  BETTER_AUTH_URL: "http://localhost:3000",
  BETTER_AUTH_SECRET: "pizzahub-test-secret-at-least-32-characters",
  MONGODB_URI: "mongodb://127.0.0.1:27017/pizzahub_test_placeholder",
} as const;

describe("Stage 1: Stripe env validation and lazy client foundation", () => {
  afterEach(() => {
    resetStripeClientForTests();
  });

  it("treats Stripe env vars as optional when omitted or whitespace", () => {
    const omitted = parseEnv({ ...BASE_ENV });
    expect(omitted.STRIPE_SECRET_KEY).toBeUndefined();
    expect(omitted.STRIPE_WEBHOOK_SECRET).toBeUndefined();
    expect(omitted.STRIPE_PREMIUM_PRICE_ID).toBeUndefined();

    const blank = parseEnv({
      ...BASE_ENV,
      STRIPE_SECRET_KEY: "   ",
      STRIPE_WEBHOOK_SECRET: "",
      STRIPE_PREMIUM_PRICE_ID: "",
    });
    expect(blank.STRIPE_SECRET_KEY).toBeUndefined();
    expect(blank.STRIPE_WEBHOOK_SECRET).toBeUndefined();
    expect(blank.STRIPE_PREMIUM_PRICE_ID).toBeUndefined();
  });

  it("parses configured Stripe environment values cleanly", () => {
    const configured = parseEnv({
      ...BASE_ENV,
      STRIPE_SECRET_KEY: "sk_test_fake_key",
      STRIPE_WEBHOOK_SECRET: "whsec_fake_secret",
      STRIPE_PREMIUM_PRICE_ID: "price_fake_123",
    });

    expect(configured.STRIPE_SECRET_KEY).toBe("sk_test_fake_key");
    expect(configured.STRIPE_WEBHOOK_SECRET).toBe("whsec_fake_secret");
    expect(configured.STRIPE_PREMIUM_PRICE_ID).toBe("price_fake_123");
  });

  it("allows createApp() startup without Stripe keys and throws 503 when Stripe is requested", () => {
    expect(() => createApp()).not.toThrow();
    expect(isStripeConfigured(undefined)).toBe(false);
    expect(isStripeConfigured("   ")).toBe(false);

    try {
      getStripeClient(undefined);
      expect.fail("Expected getStripeClient() to throw AppError");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).status).toBe(503);
      expect((error as AppError).code).toBe("STRIPE_NOT_CONFIGURED");
    }

    expect(() =>
      getStripeCheckoutConfig({
        STRIPE_SECRET_KEY: "sk_test_fake_key",
        STRIPE_PREMIUM_PRICE_ID: undefined,
      }),
    ).toThrowError(AppError);

    expect(() =>
      getStripeCheckoutConfig({
        STRIPE_SECRET_KEY: undefined,
        STRIPE_PREMIUM_PRICE_ID: "price_fake_123",
      }),
    ).toThrowError(AppError);

    expect(() => getStripeWebhookSecret(undefined)).toThrowError(AppError);
  });

  it("lazily caches Stripe client instances per key and supports test mocking", () => {
    const first = getStripeClient("sk_test_first_placeholder");
    const second = getStripeClient("sk_test_first_placeholder");
    const third = getStripeClient("sk_test_second_placeholder");

    expect(first).toBeInstanceOf(Stripe);
    expect(second).toBe(first);
    expect(third).not.toBe(first);

    const mockClient = { mockMarker: true } as unknown as Stripe;
    setStripeClientForTests(mockClient);
    expect(isStripeConfigured(undefined)).toBe(true);
    expect(getStripeClient(undefined)).toBe(mockClient);

    resetStripeClientForTests();
    expect(isStripeConfigured(undefined)).toBe(false);
  });
});

describe("Stage 1: User and Transaction model compatibility for Stripe", () => {
  beforeAll(async () => {
    await startTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
    await TransactionModel.syncIndexes();
  });

  afterAll(async () => {
    await stopTestDatabase();
  });

  it("preserves User defaults and stores optional stripeCustomerId and stripeSubscriptionId", async () => {
    const vendor = await UserModel.create({
      _id: new Types.ObjectId(),
      name: "Stripe Model Vendor",
      email: "stripe-vendor@example.com",
      emailVerified: true,
      role: "vendor",
      businessName: "Stripe Kitchen",
    });

    expect(vendor.subscriptionPlan).toBe("free");
    expect(vendor.subscriptionExpiresAt).toBeNull();
    expect(vendor.stripeCustomerId).toBeNull();
    expect(vendor.stripeSubscriptionId).toBeNull();

    vendor.stripeCustomerId = "cus_test_123";
    vendor.stripeSubscriptionId = "sub_test_456";
    await vendor.save();

    const reloaded = await UserModel.findById(vendor._id).lean();
    expect(reloaded?.stripeCustomerId).toBe("cus_test_123");
    expect(reloaded?.stripeSubscriptionId).toBe("sub_test_456");
  });

  it("supports optional Stripe transaction fields and preserves unique indexes", async () => {
    const vendorId = new Types.ObjectId();

    const legacyCompatible = await TransactionModel.create({
      vendorId,
      plan: "premium",
      amount: 1500,
    });
    expect(legacyCompatible.type).toBe("subscription");
    expect(legacyCompatible.currency).toBe("BDT");
    expect(legacyCompatible.status).toBe("pending");
    expect(legacyCompatible.stripeSessionId).toBeUndefined();
    expect(legacyCompatible.stripeSubscriptionId).toBeNull();
    expect(legacyCompatible.stripeEventId).toBeUndefined();

    // Regression: multiple pending transactions without stripeSessionId or stripeEventId
    // (both omitted and explicitly null) must coexist without sparse-index collisions.
    const secondPending = await TransactionModel.create({
      vendorId,
      plan: "premium",
      amount: 1500,
      status: "pending",
      stripeSubscriptionId: "sub_test_999",
    });
    expect(secondPending.stripeSubscriptionId).toBe("sub_test_999");

    const thirdPendingWithNulls = await TransactionModel.create({
      vendorId,
      plan: "premium",
      amount: 1500,
      status: "pending",
      stripeSessionId: null,
      stripeEventId: null,
    });
    expect(thirdPendingWithNulls.stripeSessionId).toBeUndefined();
    expect(thirdPendingWithNulls.stripeEventId).toBeUndefined();

    const pendingCount = await TransactionModel.countDocuments({ vendorId, status: "pending" });
    expect(pendingCount).toBe(3);

    const withIds = await TransactionModel.create({
      vendorId,
      plan: "premium",
      amount: 1500,
      currency: "usd",
      status: "succeeded",
      stripeSessionId: "cs_test_unique_1",
      stripePaymentIntentId: "pi_test_1",
      stripeSubscriptionId: "sub_test_1",
      stripeEventId: "evt_test_unique_1",
      paidAt: new Date(),
    });
    expect(withIds.currency).toBe("USD");
    expect(withIds.stripeEventId).toBe("evt_test_unique_1");

    await expect(
      TransactionModel.create({
        vendorId,
        plan: "premium",
        amount: 1500,
        stripeSessionId: "cs_test_unique_2",
        stripeEventId: "evt_test_unique_1",
      }),
    ).rejects.toMatchObject({ code: 11000 });

    await expect(
      TransactionModel.create({
        vendorId,
        plan: "premium",
        amount: 1500,
        stripeSessionId: "cs_test_unique_1",
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });
});
