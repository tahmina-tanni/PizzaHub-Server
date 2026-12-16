import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import { Types } from "mongoose";
import { createApp } from "../src/app.js";
import { FREE_ACTIVE_ITEM_LIMIT } from "../src/config/constants.js";
import { MenuItemModel } from "../src/models/menu-item.model.js";
import { OrderModel } from "../src/models/order.model.js";
import { TransactionModel } from "../src/models/transaction.model.js";
import { UserModel } from "../src/models/user.model.js";
import {
  clearBusinessData,
  startTestDatabase,
  stopTestDatabase,
} from "./helpers/database.js";
import { createAuthAccount, createMenuItem, futureDate } from "./helpers/accounts.js";

describe("Phase 6: Admin overview, user management, menu moderation, and read-only transactions", () => {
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

  it("enforces authentication and admin-only role on all /api/admin/* endpoints", async () => {
    const customer = await createAuthAccount(server, { role: "customer" });
    const vendor = await createAuthAccount(server, { role: "vendor" });
    const fakeId = new Types.ObjectId().toString();

    const routes: Array<{
      method: "get" | "patch" | "delete";
      path: string;
      body?: object;
    }> = [
      { method: "get", path: "/api/admin/overview" },
      { method: "get", path: "/api/admin/users" },
      { method: "patch", path: `/api/admin/users/${fakeId}/block`, body: { isBlocked: true } },
      { method: "get", path: "/api/admin/menu" },
      { method: "patch", path: `/api/admin/menu/${fakeId}/approve` },
      { method: "patch", path: `/api/admin/menu/${fakeId}/reject`, body: { reason: "Bad image" } },
      { method: "patch", path: `/api/admin/menu/${fakeId}/status`, body: { status: "inactive" } },
      { method: "delete", path: `/api/admin/menu/${fakeId}` },
      { method: "get", path: "/api/admin/transactions" },
    ];

    for (const route of routes) {
      await request(server)[route.method](route.path).send(route.body).expect(401);
      await request(server)[route.method](route.path)
        .set("Authorization", `Bearer ${customer.token}`)
        .send(route.body)
        .expect(403);
      await request(server)[route.method](route.path)
        .set("Authorization", `Bearer ${vendor.token}`)
        .send(route.body)
        .expect(403);
    }
  });

  it("prevents an admin from blocking another admin, but still allows unblocking one", async () => {
    const admin = await createAuthAccount(server, { role: "admin", name: "Chief Admin" });
    const otherAdmin = await createAuthAccount(server, { role: "admin", name: "Second Admin" });

    const blockOther = await request(server)
      .patch(`/api/admin/users/${otherAdmin.id}/block`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ isBlocked: true })
      .expect(403);
    expect(blockOther.body.error.code).toBe("CANNOT_BLOCK_ADMIN");

    const stillActive = await UserModel.findById(otherAdmin.id).lean();
    expect(stillActive?.isBlocked).not.toBe(true);
    expect(stillActive?.role).toBe("admin");

    // The other admin keeps full access.
    await request(server)
      .get("/api/admin/overview")
      .set("Authorization", `Bearer ${otherAdmin.token}`)
      .expect(200);

    // An admin who was blocked before this rule existed can still be restored.
    await UserModel.updateOne({ _id: otherAdmin.id }, { $set: { isBlocked: true } });
    const unblock = await request(server)
      .patch(`/api/admin/users/${otherAdmin.id}/block`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ isBlocked: false })
      .expect(200);
    expect(unblock.body.user.isBlocked).toBe(false);

    // Unknown users are still reported as not found.
    const missing = await request(server)
      .patch(`/api/admin/users/${new Types.ObjectId().toString()}/block`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ isBlocked: true })
      .expect(404);
    expect(missing.body.error.code).toBe("USER_NOT_FOUND");
  });

  it("lists users with search/role/status filters, blocks/unblocks users, and prevents self-block", async () => {
    const admin = await createAuthAccount(server, { role: "admin", name: "Chief Admin" });
    const vendor = await createAuthAccount(server, {
      role: "vendor",
      name: "Oven Master",
      businessName: "Dhaka Hearth",
      location: "Dhaka",
    });
    const customer = await createAuthAccount(server, {
      role: "customer",
      name: "Pizza Lover",
    });

    await createMenuItem(vendor.id, { name: "Hearth Margherita" });

    // Admin cannot block their own account.
    const selfBlock = await request(server)
      .patch(`/api/admin/users/${admin.id}/block`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ isBlocked: true })
      .expect(409);
    expect(selfBlock.body.error.code).toBe("CANNOT_BLOCK_SELF");

    // Search and filter users without leaking secrets.
    const vendorSearch = await request(server)
      .get("/api/admin/users")
      .query({ role: "vendor", search: "Hearth" })
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);
    expect(vendorSearch.body.users).toHaveLength(1);
    expect(vendorSearch.body.users[0]).toMatchObject({
      id: vendor.id,
      businessName: "Dhaka Hearth",
      role: "vendor",
      isBlocked: false,
    });
    expect(vendorSearch.body.users[0]).not.toHaveProperty("password");
    expect(vendorSearch.body.users[0]).not.toHaveProperty("passwordHash");

    // Block vendor: immediately revokes protected access and hides items from public menu.
    const blocked = await request(server)
      .patch(`/api/admin/users/${vendor.id}/block`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ isBlocked: true })
      .expect(200);
    expect(blocked.body.user.isBlocked).toBe(true);

    const vendorBlockedMe = await request(server)
      .get("/api/vendor/overview")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(403);
    expect(vendorBlockedMe.body.error.code).toBe("USER_BLOCKED");

    const publicWhileBlocked = await request(server).get("/api/menu").expect(200);
    expect(publicWhileBlocked.body.items).toHaveLength(0);

    // Filter blocked users.
    const blockedList = await request(server)
      .get("/api/admin/users")
      .query({ status: "blocked" })
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);
    expect(blockedList.body.users.map((u: { id: string }) => u.id)).toContain(vendor.id);
    expect(blockedList.body.users.map((u: { id: string }) => u.id)).not.toContain(customer.id);

    // Unblock vendor restores access and public menu visibility.
    const unblocked = await request(server)
      .patch(`/api/admin/users/${vendor.id}/block`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ isBlocked: false })
      .expect(200);
    expect(unblocked.body.user.isBlocked).toBe(false);

    await request(server)
      .get("/api/vendor/overview")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(200);
    const publicAfterUnblock = await request(server).get("/api/menu").expect(200);
    expect(publicAfterUnblock.body.items).toHaveLength(1);
  });

  it("supports admin menu moderation, published status overrides, Free-limit enforcement, and order-safe deletion", async () => {
    const admin = await createAuthAccount(server, { role: "admin" });
    const vendor = await createAuthAccount(server, { role: "vendor", location: "Dhaka" });
    const customer = await createAuthAccount(server, { role: "customer" });

    // Create 3 active items so Free vendor hits active limit.
    const activeItems = [];
    for (let i = 0; i < FREE_ACTIVE_ITEM_LIMIT; i += 1) {
      activeItems.push(await createMenuItem(vendor.id, { name: `Active ${i}` }));
    }
    const pendingItem = await createMenuItem(vendor.id, {
      name: "Pending Moderation Pie",
      approvalStatus: "pending",
    });
    const unreferencedItem = await createMenuItem(vendor.id, {
      name: "Delete Safe Pie",
      approvalStatus: "rejected",
      isAvailable: false,
    });

    // List all items with search/status filters.
    const allMenu = await request(server)
      .get("/api/admin/menu")
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);
    expect(allMenu.body.counts).toMatchObject({
      all: 5,
      approved: 3,
      pending: 1,
      inactive: 0,
      rejected: 1,
    });

    // Approve 4th item -> becomes approved + inactive due to Free limit.
    const approvedFourth = await request(server)
      .patch(`/api/admin/menu/${pendingItem._id}/approve`)
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);
    expect(approvedFourth.body.item).toMatchObject({
      approvalStatus: "approved",
      isAvailable: false,
      status: "inactive",
    });

    // Published status override: cannot force inactive 4th item active while Free limit is full.
    const limitOverride = await request(server)
      .patch(`/api/admin/menu/${pendingItem._id}/status`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ status: "approved" })
      .expect(409);
    expect(limitOverride.body.error.code).toBe("FREE_ITEM_LIMIT_REACHED");

    // Admin pauses an active item, then activates the 4th item, then rejects a published item.
    const paused = await request(server)
      .patch(`/api/admin/menu/${activeItems[0]!._id}/status`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ status: "inactive" })
      .expect(200);
    expect(paused.body.item.status).toBe("inactive");

    const activatedFourth = await request(server)
      .patch(`/api/admin/menu/${pendingItem._id}/status`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ status: "approved" })
      .expect(200);
    expect(activatedFourth.body.item.status).toBe("approved");

    // Rejection via status override requires reason.
    await request(server)
      .patch(`/api/admin/menu/${pendingItem._id}/status`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ status: "rejected" })
      .expect(400);

    const rejectedPublished = await request(server)
      .patch(`/api/admin/menu/${pendingItem._id}/status`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ status: "rejected", reason: "Violates menu policy." })
      .expect(200);
    expect(rejectedPublished.body.item).toMatchObject({
      status: "rejected",
      isAvailable: false,
      rejectionReason: "Violates menu policy.",
    });

    // Delete item without order history succeeds.
    await request(server)
      .delete(`/api/admin/menu/${unreferencedItem._id}`)
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(204);
    expect(await MenuItemModel.findById(unreferencedItem._id).lean()).toBeNull();

    // Item with order history cannot be deleted by admin.
    const orderedItem = activeItems[1]!;
    await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(orderedItem._id),
        deliveryDate: futureDate(2),
        deliveryAddress: "12 Admin Test Road, Dhaka",
      })
      .expect(201);

    const blockedDelete = await request(server)
      .delete(`/api/admin/menu/${orderedItem._id}`)
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(409);
    expect(blockedDelete.body.error.code).toBe("ITEM_HAS_ORDER_HISTORY");

    // Concurrent customer order vs admin delete is serialized by shared item write-lock.
    const raceItem = activeItems[2]!;
    const [orderRes, deleteRes] = await Promise.all([
      request(server)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customer.token}`)
        .send({
          itemId: String(raceItem._id),
          deliveryDate: futureDate(4),
          deliveryAddress: "14 Admin Race Road, Dhaka",
        }),
      request(server)
        .delete(`/api/admin/menu/${raceItem._id}`)
        .set("Authorization", `Bearer ${admin.token}`),
    ]);

    const existsAfter = (await MenuItemModel.findById(raceItem._id).lean()) !== null;
    const orderCount = await OrderModel.countDocuments({ itemId: raceItem._id });
    if (orderRes.status === 201) {
      expect(deleteRes.status).toBe(409);
      expect(existsAfter).toBe(true);
      expect(orderCount).toBe(1);
    } else {
      expect(orderRes.status).toBe(404);
      expect(deleteRes.status).toBe(204);
      expect(existsAfter).toBe(false);
      expect(orderCount).toBe(0);
    }
  });

  it("returns platform overview stats and strictly read-only transactions", async () => {
    const admin = await createAuthAccount(server, { role: "admin" });
    const vendor = await createAuthAccount(server, {
      role: "vendor",
      businessName: "Revenue Kitchen",
      location: "Dhaka",
    });
    const customer = await createAuthAccount(server, { role: "customer" });
    const item = await createMenuItem(vendor.id);

    await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(item._id),
        deliveryDate: futureDate(1),
        deliveryAddress: "25 Lake Road, Dhaka",
      })
      .expect(201);

    const succeededTx = await TransactionModel.create({
      vendorId: vendor.id,
      type: "subscription",
      plan: "premium",
      amount: 1500,
      currency: "BDT",
      status: "succeeded",
      stripeSessionId: "cs_test_success_1",
      paidAt: new Date(),
    });
    const failedTx = await TransactionModel.create({
      vendorId: vendor.id,
      type: "subscription",
      plan: "premium",
      amount: 1500,
      currency: "BDT",
      status: "failed",
      stripeSessionId: "cs_test_failed_1",
    });

    const overview = await request(server)
      .get("/api/admin/overview")
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);

    expect(overview.body.users.vendors).toBeGreaterThanOrEqual(1);
    expect(overview.body.users.customers).toBeGreaterThanOrEqual(1);
    expect(overview.body.users.admins).toBeGreaterThanOrEqual(1);
    expect(overview.body.menuItems).toMatchObject({ total: 1, active: 1 });
    expect(overview.body.orders).toMatchObject({ total: 1, pending: 1 });
    expect(overview.body.transactions).toMatchObject({
      total: 2,
      succeeded: 1,
      failed: 1,
      totalRevenue: 1500,
    });
    expect(overview.body.ordersLast7Days).toHaveLength(7);

    // Transactions listing & filtering.
    const txList = await request(server)
      .get("/api/admin/transactions")
      .query({ search: "Revenue Kitchen" })
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);
    expect(txList.body.transactions).toHaveLength(2);
    expect(txList.body.totalRevenue).toBe(1500);
    expect(txList.body.transactions[0].vendor.name).toBe("Revenue Kitchen");

    const failedOnly = await request(server)
      .get("/api/admin/transactions")
      .query({ status: "failed" })
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);
    expect(failedOnly.body.transactions).toHaveLength(1);
    expect(failedOnly.body.transactions[0].id).toBe(String(failedTx._id));

    // Transactions are strictly read-only: no mutation routes exist.
    await request(server)
      .patch(`/api/admin/transactions/${failedTx._id}`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ status: "succeeded" })
      .expect(404);
    await request(server)
      .put(`/api/admin/transactions/${failedTx._id}`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ status: "succeeded" })
      .expect(404);
    await request(server)
      .delete(`/api/admin/transactions/${succeededTx._id}`)
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(404);

    // Ensure failed transaction remained failed in MongoDB.
    const storedFailed = await TransactionModel.findById(failedTx._id).lean();
    expect(storedFailed?.status).toBe("failed");
    expect(await UserModel.countDocuments({ _id: admin.id, role: "admin" })).toBe(1);
  });
});
