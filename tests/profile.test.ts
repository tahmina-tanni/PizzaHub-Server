import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { UserModel } from "../src/models/user.model.js";
import {
  clearBusinessData,
  startTestDatabase,
  stopTestDatabase,
} from "./helpers/database.js";
import { createAuthAccount } from "./helpers/accounts.js";

describe("Customer profile settings", () => {
  let server: Server;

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

  it("requires authentication and a customer account", async () => {
    await request(server).get("/api/profile").expect(401);

    const vendor = await createAuthAccount(server, { role: "vendor" });
    const admin = await createAuthAccount(server, { role: "admin" });

    await request(server)
      .get("/api/profile")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(403);
    await request(server)
      .get("/api/profile")
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(403);
    await request(server)
      .patch("/api/profile")
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({ name: "Nope" })
      .expect(403);
  });

  it("returns the signed-in customer's profile without identity secrets", async () => {
    const customer = await createAuthAccount(server, {
      role: "customer",
      name: "Profile Person",
    });

    const response = await request(server)
      .get("/api/profile")
      .set("Authorization", `Bearer ${customer.token}`)
      .expect(200);

    expect(response.body.profile).toMatchObject({
      id: customer.id,
      name: "Profile Person",
      email: customer.email,
      role: "customer",
      isBlocked: false,
    });
    expect(response.body.profile).not.toHaveProperty("password");
    expect(response.body.profile).not.toHaveProperty("passwordHash");
  });

  it("updates the name and ignores email, role, blocked status, and plan", async () => {
    const customer = await createAuthAccount(server, {
      role: "customer",
      name: "Original Name",
    });
    const attemptedEmail = `updated-${Date.now()}@example.com`;

    const response = await request(server)
      .patch("/api/profile")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        name: "Updated Name",
        email: attemptedEmail,
        role: "admin",
        isBlocked: true,
        subscriptionPlan: "premium",
      })
      .expect(200);

    expect(response.body.profile).toMatchObject({
      id: customer.id,
      name: "Updated Name",
      email: customer.email,
      role: "customer",
      isBlocked: false,
    });

    const stored = await UserModel.findById(customer.id).lean();
    expect(stored).not.toBeNull();
    expect(stored!.name).toBe("Updated Name");
    expect(stored!.email).toBe(customer.email);
    expect(stored!.role).toBe("customer");
    expect(stored!.isBlocked).toBe(false);
    expect(stored!.subscriptionPlan).toBe("free");
  });

  it("prevents email changes and rejects invalid profile updates", async () => {
    const customer = await createAuthAccount(server, { role: "customer" });
    const other = await createAuthAccount(server, { role: "customer" });
    const auth = (body: Record<string, unknown>) =>
      request(server)
        .patch("/api/profile")
        .set("Authorization", `Bearer ${customer.token}`)
        .send(body);

    const empty = await auth({});
    expect(empty.status).toBe(400);
    expect(empty.body.error.code).toBe("VALIDATION_ERROR");

    const shortName = await auth({ name: "A" });
    expect(shortName.status).toBe(400);
    expect(shortName.body.error.code).toBe("VALIDATION_ERROR");

    const emailOnly = await auth({ email: `new-${Date.now()}@example.com` });
    expect(emailOnly.status).toBe(400);
    expect(emailOnly.body.error.code).toBe("VALIDATION_ERROR");

    const duplicateEmail = await auth({ email: other.email });
    expect(duplicateEmail.status).toBe(400);
    expect(duplicateEmail.body.error.code).toBe("VALIDATION_ERROR");

    const stored = await UserModel.findById(customer.id).lean();
    expect(stored!.email).toBe(customer.email);

    const nameOnly = await auth({ name: "Valid Name" });
    expect(nameOnly.status).toBe(200);
    expect(nameOnly.body.profile).toMatchObject({
      name: "Valid Name",
      email: customer.email,
      role: "customer",
      isBlocked: false,
    });
  });
});
