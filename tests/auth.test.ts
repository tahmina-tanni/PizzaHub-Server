import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { buildAuthErrorURL } from "../src/lib/auth.js";
import { buildCookieSettings, sessionCookieNames } from "../src/lib/cookies.js";
import { errorHandler } from "../src/middleware/error-handler.js";
import { requireAuth } from "../src/middleware/require-auth.js";
import { requireRole } from "../src/middleware/require-role.js";
import { UserModel } from "../src/models/user.model.js";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/database.js";

const ORIGIN = "http://localhost:3000";

describe("Better Auth signup validation, JWT verification, and RBAC", () => {
  let app: Express;
  let server: Server;
  let rbacApp: Express;

  beforeAll(async () => {
    await startTestDatabase();
    app = createApp();
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test server did not expose a TCP port.");
    }
    process.env.AUTH_JWKS_URL = `http://127.0.0.1:${address.port}/api/auth/jwks`;

    rbacApp = express();
    rbacApp.get("/private", requireAuth, (req, res) => {
      res.json({ user: req.user });
    });
    rbacApp.get("/admin", requireAuth, requireRole("admin"), (_req, res) => {
      res.json({ ok: true });
    });
    rbacApp.use(errorHandler);

    await clearTestDatabase();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopTestDatabase();
  });

  it("sends OAuth failures without a per-request error URL to the client login page", async () => {
    expect(buildAuthErrorURL("https://app.example.com/")).toBe(
      "https://app.example.com/login?error=oauth",
    );

    // Callback without any OAuth state (e.g. expired or replayed link).
    const callback = await request(server).get("/api/auth/callback/google").expect(302);
    const callbackURL = new URL(callback.headers.location);
    expect(callbackURL.origin).toBe(ORIGIN);
    expect(callbackURL.pathname).toBe("/login");
    expect(callbackURL.searchParams.getAll("error")).toEqual(["oauth", "state_not_found"]);

    // Better Auth's own error page redirects there too instead of rendering HTML.
    const errorPage = await request(server)
      .get("/api/auth/error")
      .query({ error: "state_mismatch" })
      .expect(302);
    const errorPageURL = new URL(errorPage.headers.location);
    expect(errorPageURL.origin).toBe(ORIGIN);
    expect(errorPageURL.pathname).toBe("/login");
    expect(errorPageURL.searchParams.getAll("error")).toEqual(["oauth", "state_mismatch"]);
    expect(errorPageURL.searchParams.has("returnTo")).toBe(false);
  });

  it("rejects passwords shorter than eight characters", async () => {
    const response = await request(server)
      .post("/api/auth/sign-up/email")
      .set("Origin", ORIGIN)
      .send({
        email: `short-${Date.now()}@example.com`,
        password: "short",
        name: "Short Password",
      });

    expect(response.status).toBe(400);
  });

  it("blocks self-registration as an admin", async () => {
    const email = `admin-attempt-${Date.now()}@example.com`;
    const response = await request(server)
      .post("/api/auth/sign-up/email")
      .set("Origin", ORIGIN)
      .send({
        email,
        password: "AdminAttempt123!",
        name: "Admin Attempt",
        role: "admin",
      });

    expect(response.status).toBe(400);
    expect(await UserModel.countDocuments({ email })).toBe(0);
  });

  it("issues a session cookie, JWT, and enforces current database roles", async () => {
    const email = `jwt-${Date.now()}@example.com`;
    const agent = request.agent(server);

    const signUp = await agent
      .post("/api/auth/sign-up/email")
      .set("Origin", ORIGIN)
      .send({
        email,
        password: "CustomerPass123!",
        name: "JWT Customer",
        role: "customer",
      })
      .expect(200);

    const setCookie = signUp.headers["set-cookie"] as unknown as string[] | undefined;
    expect(setCookie).toBeDefined();
    const sessionCookie = (setCookie ?? []).find((cookie) =>
      cookie.startsWith("pizzahub.session_token="),
    );
    expect(sessionCookie).toBeDefined();
    const lowerCookie = (sessionCookie ?? "").toLowerCase();
    expect(lowerCookie).toContain("httponly");
    expect(lowerCookie).toContain("samesite=lax");
    expect(lowerCookie).toContain("path=/");
    expect(lowerCookie).not.toContain("secure");

    const tokenResponse = await agent.get("/api/auth/token").expect(200);
    const token = tokenResponse.body.token as string;
    expect(typeof token).toBe("string");

    const userId = signUp.body.user.id as string;

    const me = await request(server)
      .get("/api/me")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);
    expect(me.body.user.id).toBe(userId);
    expect(me.body.user.role).toBe("customer");

    await request(rbacApp)
      .get("/private")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);

    await request(rbacApp)
      .get("/admin")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);

    await UserModel.updateOne({ _id: userId }, { $set: { role: "admin" } });

    await request(rbacApp)
      .get("/admin")
      .set("Authorization", `Bearer ${token}`)
      .expect(200);

    await UserModel.updateOne({ _id: userId }, { $set: { isBlocked: true } });

    const blocked = await request(rbacApp)
      .get("/private")
      .set("Authorization", `Bearer ${token}`)
      .expect(403);
    expect(blocked.body.error.code).toBe("USER_BLOCKED");

    await request(rbacApp)
      .get("/private")
      .set("Authorization", "Bearer not-a-jwt")
      .expect(401);
  });

  it("documents host-only and shared-domain cookie settings", () => {
    const development = buildCookieSettings({ nodeEnv: "development" });
    expect(development).toEqual({
      cookiePrefix: "pizzahub",
      defaultCookieAttributes: {
        httpOnly: true,
        secure: false,
        sameSite: "lax",
        path: "/",
      },
    });

    const production = buildCookieSettings({ nodeEnv: "production" });
    expect(production.defaultCookieAttributes.secure).toBe(true);
    expect(production.crossSubDomainCookies).toBeUndefined();

    const shared = buildCookieSettings({
      nodeEnv: "production",
      cookieDomain: ".example.com",
    });
    expect(shared.crossSubDomainCookies).toEqual({
      enabled: true,
      domain: ".example.com",
    });

    expect(sessionCookieNames()).toEqual([
      "__Secure-pizzahub.session_token",
      "pizzahub.session_token",
    ]);
  });
});
