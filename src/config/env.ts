import { z } from "zod";

const optionalString = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().min(1).optional(),
);

const optionalUrl = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
  z.string().url().optional(),
);

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().max(65535).default(5000),

  CLIENT_URL: z.string().url().default("http://localhost:3000"),
  BETTER_AUTH_TRUSTED_ORIGINS: optionalString,

  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),

  BETTER_AUTH_SECRET: z
    .string()
    .min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
  BETTER_AUTH_URL: z.string().url().default("http://localhost:3000"),
  AUTH_JWKS_URL: optionalUrl,
  AUTH_COOKIE_DOMAIN: optionalString,

  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,

  ADMIN_EMAIL: optionalString,
  ADMIN_PASSWORD: optionalString,
  ADMIN_NAME: optionalString,

  IMGBB_API_KEY: optionalString,

  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  STRIPE_PREMIUM_PRICE_ID: optionalString,
});

export function parseEnv(source: Record<string, string | undefined> = process.env) {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  const raw = parsed.data;

  return {
    ...raw,
    isProduction: raw.NODE_ENV === "production",
    isTest: raw.NODE_ENV === "test",
    trustedOrigins: [
      raw.CLIENT_URL,
      raw.BETTER_AUTH_URL,
      ...(raw.BETTER_AUTH_TRUSTED_ORIGINS
        ? raw.BETTER_AUTH_TRUSTED_ORIGINS.split(",").map((origin) => origin.trim())
        : []),
    ].filter(Boolean),
  } as const;
}

export const env = parseEnv(process.env);

export type Env = typeof env;
