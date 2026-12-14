import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { FREE_ACTIVE_ITEM_LIMIT } from "../src/config/constants.js";
import { MenuItemModel } from "../src/models/menu-item.model.js";
import { UserModel } from "../src/models/user.model.js";
import { clearBusinessData, startTestDatabase, stopTestDatabase } from "./helpers/database.js";
import { createAuthAccount, createMenuItem } from "./helpers/accounts.js";

describe("Stage 2: Subscription expiry synchronization across HTTP services", () => {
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

  it("downgrades an expired Premium vendor on /api/me and /api/vendor/* reads", async () => {
    const vendor = await createAuthAccount(server, {
      role: "vendor",
      businessName: "Expired Kitchen",
      plan: "premium",
    });
    await UserModel.updateOne(
      { _id: vendor.id },
      {
        $set: {
          subscriptionPlan: "premium",
          subscriptionExpiresAt: new Date(Date.now() - 5 * 60_000),
          stripeSubscriptionId: "sub_http_expired",
        },
      },
    );

    const items = [];
    for (let index = 0; index < 5; index += 1) {
      items.push(
        await MenuItemModel.create({
          vendorId: vendor.id,
          name: `Pie ${index}`,
          description: "Test expiry item",
          price: 550,
          category: "classic-pizza",
          imageUrl: "https://i.ibb.co/test/pie.jpg",
          approvalStatus: "approved",
          isAvailable: true,
          approvedAt: new Date(Date.UTC(2026, 3, index + 1)),
        }),
      );
    }

    const me = await request(server)
      .get("/api/me")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(200);
    expect(me.body.user.subscriptionPlan).toBe("free");
    expect(me.body.user.subscriptionExpiresAt).toBeNull();

    const overview = await request(server)
      .get("/api/vendor/overview")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(200);
    expect(overview.body.plan).toEqual({
      subscriptionPlan: "free",
      subscriptionExpiresAt: null,
      isPremium: false,
      activeLimit: FREE_ACTIVE_ITEM_LIMIT,
      activeItemCount: FREE_ACTIVE_ITEM_LIMIT,
    });
    expect(overview.body.items).toMatchObject({
      total: 5,
      active: 3,
      inactive: 2,
    });

    const profile = await request(server)
      .get("/api/vendor/profile")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(200);
    expect(profile.body.profile.subscriptionPlan).toBe("free");
    expect(profile.body.profile.isPremium).toBe(false);

    const vendorMenu = await request(server)
      .get("/api/vendor/menu")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(200);
    expect(vendorMenu.body.counts).toMatchObject({
      all: 5,
      approved: 3,
      inactive: 2,
    });

    // Reactivating one of the deactivated items now hits the 3-item Free cap.
    await request(server)
      .patch(`/api/vendor/menu/${items[0]!._id}/availability`)
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({ isAvailable: true })
      .expect(409);
  });

  it("normalizes expired and blocked vendors in admin user and menu moderation endpoints", async () => {
    const admin = await createAuthAccount(server, { role: "admin" });
    const expiredVendor = await createAuthAccount(server, {
      role: "vendor",
      businessName: "Admin Expired Oven",
      plan: "premium",
    });
    const blockedPremium = await createAuthAccount(server, {
      role: "vendor",
      businessName: "Admin Blocked Oven",
      plan: "premium",
      isBlocked: true,
    });

    await UserModel.updateOne(
      { _id: expiredVendor.id },
      { $set: { subscriptionExpiresAt: new Date(Date.now() - 60_000) } },
    );
    await UserModel.updateOne(
      { _id: blockedPremium.id },
      { $set: { subscriptionExpiresAt: new Date(Date.now() + 86_400_000) } },
    );

    for (let index = 0; index < 4; index += 1) {
      await createMenuItem(expiredVendor.id, { name: `Expired ${index}` });
    }
    await createMenuItem(blockedPremium.id, { name: "Blocked Premium Pie" });

    const adminMenu = await request(server)
      .get("/api/admin/menu")
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);

    const blockedItem = adminMenu.body.items.find(
      (item: { name: string }) => item.name === "Blocked Premium Pie",
    );
    expect(blockedItem.vendor.isBlocked).toBe(true);
    expect(blockedItem.vendor.subscriptionPlan).toBe("free");

    const expiredItem = adminMenu.body.items.find(
      (item: { name: string }) => item.name === "Expired 0",
    );
    expect(expiredItem.vendor.subscriptionPlan).toBe("free");
    expect(adminMenu.body.counts).toMatchObject({
      approved: 4, // 3 active from downgraded expired vendor + 1 approved item from blocked vendor
      inactive: 1,
    });

    const adminUsers = await request(server)
      .get("/api/admin/users")
      .query({ role: "vendor" })
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);

    const listedExpired = adminUsers.body.users.find(
      (user: { id: string }) => user.id === expiredVendor.id,
    );
    expect(listedExpired.subscriptionPlan).toBe("free");
    expect(listedExpired.subscriptionExpiresAt).toBeNull();
  });
});
