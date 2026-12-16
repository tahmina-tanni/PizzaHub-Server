import { betterAuth } from "better-auth";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { jwt } from "better-auth/plugins";
import { z } from "zod";
import { env } from "../config/env.js";
import { getMongo } from "./db.js";
import { buildCookieSettings } from "./cookies.js";

type AuthInstance = ReturnType<typeof betterAuth>;

/**
 * Where Better Auth sends the browser for OAuth failures it cannot route to
 * the per-request `errorCallbackURL` (for example a missing or mismatched
 * OAuth state) and for its own `/api/auth/error` page. Better Auth appends
 * `&error=<code>`; the login page shows a friendly message for `error=oauth`.
 * No `returnTo` is carried, so the next sign-in falls back to /dashboard.
 */
export function buildAuthErrorURL(clientUrl: string): string {
  return `${clientUrl.replace(/\/+$/, "")}/login?error=oauth`;
}

let authInstance: AuthInstance | null = null;

export function getAuth(): AuthInstance {
  if (authInstance) return authInstance;

  const { db, client } = getMongo();
  const cookieSettings = buildCookieSettings({
    nodeEnv: env.NODE_ENV,
    cookieDomain: env.AUTH_COOKIE_DOMAIN,
  });

  const trustedOrigins = [...new Set(env.trustedOrigins)];

  authInstance = betterAuth({
    appName: "PizzaHub",
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins,
    onAPIError: {
      errorURL: buildAuthErrorURL(env.CLIENT_URL),
    },
    database: mongodbAdapter(db, {
      client,
      usePlural: true,
    }),
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    socialProviders:
      env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
            },
          }
        : {},
    user: {
      additionalFields: {
        role: {
          type: "string",
          required: false,
          defaultValue: "customer",
          input: true,
          validator: {
            input: z.enum(["customer", "vendor"]),
          },
        },
        isBlocked: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
        },
        businessName: {
          type: "string",
          required: false,
          defaultValue: null,
          input: true,
        },
        location: {
          type: "string",
          required: false,
          defaultValue: null,
          input: true,
        },
        subscriptionPlan: {
          type: "string",
          required: false,
          defaultValue: "free",
          input: false,
        },
        subscriptionExpiresAt: {
          type: "date",
          required: false,
          defaultValue: null,
          input: false,
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
    advanced: {
      cookiePrefix: cookieSettings.cookiePrefix,
      defaultCookieAttributes: cookieSettings.defaultCookieAttributes,
      ...(cookieSettings.crossSubDomainCookies
        ? { crossSubDomainCookies: cookieSettings.crossSubDomainCookies }
        : {}),
    },
    plugins: [
      jwt({
        jwt: {
          issuer: env.BETTER_AUTH_URL,
          audience: env.BETTER_AUTH_URL,
          expirationTime: "1h",
          definePayload: ({ user }) => ({
            email: user.email,
            name: user.name,
            role: user.role,
            isBlocked: user.isBlocked,
          }),
        },
      }),
    ],
  }) as unknown as AuthInstance;

  return authInstance;
}
