import Stripe from "stripe";
import { env } from "../config/env.js";
import { AppError } from "./errors.js";

export interface StripeCheckoutConfig {
  secretKey: string;
  premiumPriceId: string;
}

let cachedClient: Stripe | null = null;
let cachedSecretKey: string | null = null;
let testClientOverride: Stripe | null = null;

function normalizeKey(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isStripeConfigured(secretKey: string | undefined = env.STRIPE_SECRET_KEY): boolean {
  return Boolean(testClientOverride || normalizeKey(secretKey));
}

export function getStripeCheckoutConfig(
  source: Pick<typeof env, "STRIPE_SECRET_KEY" | "STRIPE_PREMIUM_PRICE_ID"> = env,
): StripeCheckoutConfig {
  const secretKey = normalizeKey(source.STRIPE_SECRET_KEY);
  const premiumPriceId = normalizeKey(source.STRIPE_PREMIUM_PRICE_ID);

  if (!secretKey || !premiumPriceId) {
    throw new AppError(
      503,
      "STRIPE_NOT_CONFIGURED",
      "Stripe subscription checkout is not configured on this server.",
    );
  }

  return { secretKey, premiumPriceId };
}

export function getStripeWebhookSecret(
  secret: string | undefined = env.STRIPE_WEBHOOK_SECRET,
): string {
  const webhookSecret = normalizeKey(secret);
  if (!webhookSecret) {
    throw new AppError(
      503,
      "STRIPE_NOT_CONFIGURED",
      "Stripe webhook verification is not configured on this server.",
    );
  }
  return webhookSecret;
}

/**
 * Lazily instantiates the Stripe SDK client only when a Stripe operation is
 * requested, so the server starts and runs non-Stripe endpoints safely even
 * when Stripe credentials are omitted.
 */
export function getStripeClient(secretKey: string | undefined = env.STRIPE_SECRET_KEY): Stripe {
  if (testClientOverride) {
    return testClientOverride;
  }

  const resolvedKey = normalizeKey(secretKey);
  if (!resolvedKey) {
    throw new AppError(
      503,
      "STRIPE_NOT_CONFIGURED",
      "Stripe payment service is not configured on this server.",
    );
  }

  if (!cachedClient || cachedSecretKey !== resolvedKey) {
    cachedClient = new Stripe(resolvedKey);
    cachedSecretKey = resolvedKey;
  }

  return cachedClient;
}

/** Test-only hook to inject a fake/mock Stripe client without network calls. */
export function setStripeClientForTests(client: Stripe | null): void {
  testClientOverride = client;
}

/** Test-only helper to clear cached Stripe SDK state between test cases. */
export function resetStripeClientForTests(): void {
  cachedClient = null;
  cachedSecretKey = null;
  testClientOverride = null;
}
