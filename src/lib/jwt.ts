import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { env } from "../config/env.js";

let remoteJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let remoteJwksUrl: string | null = null;

function resolveJwksUrl(): string {
  const override = process.env.AUTH_JWKS_URL?.trim() || env.AUTH_JWKS_URL;
  if (override) return override;
  return `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/api/auth/jwks`;
}

function getRemoteJwks(): ReturnType<typeof createRemoteJWKSet> {
  const url = resolveJwksUrl();
  if (!remoteJwks || remoteJwksUrl !== url) {
    remoteJwks = createRemoteJWKSet(new URL(url));
    remoteJwksUrl = url;
  }
  return remoteJwks;
}

export async function verifyAccessToken(token: string): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, getRemoteJwks(), {
    issuer: env.BETTER_AUTH_URL,
    audience: env.BETTER_AUTH_URL,
    algorithms: ["EdDSA", "ES256", "ES512", "PS256", "RS256"],
  });
  return payload;
}
