import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import { Types } from "mongoose";
import { createApp } from "../src/app.js";
import { FREE_ACTIVE_ITEM_LIMIT } from "../src/config/constants.js";
import { env } from "../src/config/env.js";
import { MenuItemModel } from "../src/models/menu-item.model.js";
import { OrderModel } from "../src/models/order.model.js";
import { UserModel } from "../src/models/user.model.js";
import {
  clearBusinessData,
  startTestDatabase,
  stopTestDatabase,
} from "./helpers/database.js";
import { createAuthAccount, createMenuItem, futureDate } from "./helpers/accounts.js";

const VALID_IMGBB_URL = "https://i.ibb.co/phase5/margherita.jpg";
const UPDATED_IMGBB_URL = "https://i.ibb.co/phase5/margherita-v2.jpg";

describe("Phase 5: Vendor APIs, ImgBB uploads, admin moderation, and transaction locks", () => {
  let server: Server;
  const originalImgbbKey = env.IMGBB_API_KEY;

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
    (env as { IMGBB_API_KEY?: string }).IMGBB_API_KEY = originalImgbbKey;
  });

  it("enforces authentication and vendor role on all /api/vendor/* routes", async () => {
    const customer = await createAuthAccount(server, { role: "customer" });
    const admin = await createAuthAccount(server, { role: "admin" });
    const fakeId = new Types.ObjectId().toString();

    const routes: Array<{ method: "get" | "post" | "patch" | "delete"; path: string; body?: object }> = [
      { method: "get", path: "/api/vendor/overview" },
      { method: "get", path: "/api/vendor/profile" },
      { method: "patch", path: "/api/vendor/profile", body: { name: "Blocked" } },
      { method: "get", path: "/api/vendor/menu" },
      { method: "post", path: "/api/vendor/menu", body: {} },
      { method: "get", path: `/api/vendor/menu/${fakeId}` },
      { method: "patch", path: `/api/vendor/menu/${fakeId}`, body: { name: "Edit" } },
      { method: "patch", path: `/api/vendor/menu/${fakeId}/availability`, body: { isAvailable: false } },
      { method: "delete", path: `/api/vendor/menu/${fakeId}` },
      { method: "get", path: "/api/vendor/orders" },
      { method: "get", path: `/api/vendor/orders/${fakeId}` },
      { method: "patch", path: `/api/vendor/orders/${fakeId}/status`, body: { status: "accepted" } },
    ];

    for (const route of routes) {
      await request(server)[route.method](route.path).send(route.body).expect(401);
      await request(server)[route.method](route.path)
        .set("Authorization", `Bearer ${customer.token}`)
        .send(route.body)
        .expect(403);
      await request(server)[route.method](route.path)
        .set("Authorization", `Bearer ${admin.token}`)
        .send(route.body)
        .expect(403);
    }

    await request(server).post("/api/vendor/uploads").expect(401);
    await request(server)
      .post("/api/vendor/uploads")
      .set("Authorization", `Bearer ${customer.token}`)
      .set("Content-Type", "image/png")
      .send(Buffer.from("png"))
      .expect(403);
  });

  it("reads and updates vendor profile while ignoring protected fields", async () => {
    const vendor = await createAuthAccount(server, {
      role: "vendor",
      name: "Oven Owner",
      businessName: "Initial Oven",
      location: "Dhaka",
    });

    const initial = await request(server)
      .get("/api/vendor/profile")
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(200);

    expect(initial.body.profile).toMatchObject({
      id: vendor.id,
      name: "Oven Owner",
      email: vendor.email,
      businessName: "Initial Oven",
      location: "Dhaka",
      role: "vendor",
      subscriptionPlan: "free",
      isPremium: false,
    });

    await request(server)
      .patch("/api/vendor/profile")
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({ image: "https://not-imgbb.example.com/avatar.png" })
      .expect(400);

    const updated = await request(server)
      .patch("/api/vendor/profile")
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({
        name: "Updated Owner",
        businessName: "Brick Oven Kitchen",
        location: "Chattogram",
        image: VALID_IMGBB_URL,
        role: "admin",
        subscriptionPlan: "premium",
        isBlocked: true,
        email: "hijack@example.com",
      })
      .expect(200);

    expect(updated.body.profile).toMatchObject({
      name: "Updated Owner",
      businessName: "Brick Oven Kitchen",
      location: "Chattogram",
      image: VALID_IMGBB_URL,
      role: "vendor",
      subscriptionPlan: "free",
      isPremium: false,
      email: vendor.email,
    });

    const stored = await UserModel.findById(vendor.id).lean();
    expect(stored?.role).toBe("vendor");
    expect(stored?.subscriptionPlan).toBe("free");
    expect(stored?.isBlocked).toBe(false);
    expect(stored?.email).toBe(vendor.email);
  });

  it("handles ImgBB uploads via /api/vendor/uploads (success and error cases)", async () => {
    const vendor = await createAuthAccount(server, { role: "vendor" });

    (env as { IMGBB_API_KEY?: string }).IMGBB_API_KEY = undefined;
    await request(server)
      .post("/api/vendor/uploads")
      .set("Authorization", `Bearer ${vendor.token}`)
      .set("Content-Type", "image/png")
      .send(Buffer.from("png-bytes"))
      .expect(503);

    await request(server)
      .post("/api/vendor/uploads")
      .set("Authorization", `Bearer ${vendor.token}`)
      .set("Content-Type", "text/plain")
      .send("not-an-image")
      .expect(415);

    (env as { IMGBB_API_KEY?: string }).IMGBB_API_KEY = "mock-imgbb-key";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({ success: true, data: { url: VALID_IMGBB_URL } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const success = await request(server)
      .post("/api/vendor/uploads")
      .set("Authorization", `Bearer ${vendor.token}`)
      .set("Content-Type", "image/jpeg")
      .send(Buffer.from("jpeg-bytes"))
      .expect(201);

    expect(success.body.image).toEqual({ url: VALID_IMGBB_URL });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("Bad Gateway", { status: 502 }),
    );
    await request(server)
      .post("/api/vendor/uploads")
      .set("Authorization", `Bearer ${vendor.token}`)
      .set("Content-Type", "image/webp")
      .send(Buffer.from("webp-bytes"))
      .expect(502);
  });

  it("supports vendor menu CRUD, enforces ownership, and resets approval to pending on edit", async () => {
    const vendorA = await createAuthAccount(server, { role: "vendor", location: "Dhaka" });
    const vendorB = await createAuthAccount(server, { role: "vendor", location: "Sylhet" });
    const admin = await createAuthAccount(server, { role: "admin" });

    // Rejects non-ImgBB URLs and client-supplied approval/vendorId fields cannot override state.
    await request(server)
      .post("/api/vendor/menu")
      .set("Authorization", `Bearer ${vendorA.token}`)
      .send({
        name: "Invalid URL Pizza",
        description: "A very tasty classic pizza.",
        price: 550,
        category: "classic-pizza",
        location: "Banani, Dhaka",
        imageUrl: "https://example.com/not-imgbb.jpg",
      })
      .expect(400);

    const created = await request(server)
      .post("/api/vendor/menu")
      .set("Authorization", `Bearer ${vendorA.token}`)
      .send({
        name: "Wood-Fired Margherita",
        description: "San Marzano tomatoes, fresh mozzarella, and sweet basil.",
        price: 780,
        category: "classic-pizza",
        location: "Banani, Dhaka",
        imageUrl: VALID_IMGBB_URL,
        vendorId: vendorB.id,
        approvalStatus: "approved",
      })
      .expect(201);

    const itemId = created.body.item.id as string;
    expect(created.body.item).toMatchObject({
      name: "Wood-Fired Margherita",
      approvalStatus: "pending",
      status: "pending",
      isAvailable: true,
      location: "Banani, Dhaka",
    });

    // Pending item is not visible publicly.
    const publicBeforeApprove = await request(server).get("/api/menu").expect(200);
    expect(publicBeforeApprove.body.items).toHaveLength(0);

    // Vendor B cannot read, edit, toggle, or delete Vendor A's item.
    await request(server)
      .get(`/api/vendor/menu/${itemId}`)
      .set("Authorization", `Bearer ${vendorB.token}`)
      .expect(404);
    await request(server)
      .patch(`/api/vendor/menu/${itemId}`)
      .set("Authorization", `Bearer ${vendorB.token}`)
      .send({ price: 900 })
      .expect(404);
    await request(server)
      .patch(`/api/vendor/menu/${itemId}/availability`)
      .set("Authorization", `Bearer ${vendorB.token}`)
      .send({ isAvailable: false })
      .expect(404);
    await request(server)
      .delete(`/api/vendor/menu/${itemId}`)
      .set("Authorization", `Bearer ${vendorB.token}`)
      .expect(404);

    // Admin approves the item.
    const approved = await request(server)
      .patch(`/api/admin/menu/${itemId}/approve`)
      .set("Authorization", `Bearer ${admin.token}`)
      .expect(200);
    expect(approved.body.item.approvalStatus).toBe("approved");
    expect(approved.body.item.status).toBe("approved");

    // Now visible publicly.
    const publicAfterApprove = await request(server).get("/api/menu").expect(200);
    expect(publicAfterApprove.body.items).toHaveLength(1);

    // Editing item content resets approvalStatus back to pending and hides from public menu.
    const edited = await request(server)
      .patch(`/api/vendor/menu/${itemId}`)
      .set("Authorization", `Bearer ${vendorA.token}`)
      .send({ price: 820, imageUrl: UPDATED_IMGBB_URL })
      .expect(200);

    expect(edited.body.item).toMatchObject({
      price: 820,
      imageUrl: UPDATED_IMGBB_URL,
      approvalStatus: "pending",
      status: "pending",
      approvedAt: null,
      rejectionReason: null,
    });

    const publicAfterEdit = await request(server).get("/api/menu").expect(200);
    expect(publicAfterEdit.body.items).toHaveLength(0);

    // Vendor can delete an item that has no order history.
    await request(server)
      .delete(`/api/vendor/menu/${itemId}`)
      .set("Authorization", `Bearer ${vendorA.token}`)
      .expect(204);

    const listAfterDelete = await request(server)
      .get("/api/vendor/menu")
      .set("Authorization", `Bearer ${vendorA.token}`)
      .expect(200);
    expect(listAfterDelete.body.items).toHaveLength(0);
  });

  it("enforces Free vendor 3-active-item limit over HTTP including concurrent activation", async () => {
    const vendor = await createAuthAccount(server, { role: "vendor", plan: "free" });
    const admin = await createAuthAccount(server, { role: "admin" });

    // Create 5 inactive-ready items approved by admin (first 3 active, 4th & 5th inactive).
    const items = [];
    for (let i = 0; i < 5; i += 1) {
      const item = await createMenuItem(vendor.id, {
        name: `Limit Pizza ${i}`,
        approvalStatus: "pending",
        isAvailable: true,
      });
      const res = await request(server)
        .patch(`/api/admin/menu/${item._id}/approve`)
        .set("Authorization", `Bearer ${admin.token}`)
        .expect(200);
      items.push(res.body.item as { id: string; isAvailable: boolean; status: string });
    }

    expect(items.slice(0, FREE_ACTIVE_ITEM_LIMIT).every((i) => i.isAvailable)).toBe(true);
    expect(items.slice(FREE_ACTIVE_ITEM_LIMIT).every((i) => !i.isAvailable && i.status === "inactive")).toBe(true);

    // Deactivate one active item, then concurrently attempt to activate multiple inactive items.
    await request(server)
      .patch(`/api/vendor/menu/${items[0]!.id}/availability`)
      .set("Authorization", `Bearer ${vendor.token}`)
      .send({ isAvailable: false })
      .expect(200);

    const extra = await createMenuItem(vendor.id, {
      name: "Extra Approved",
      approvalStatus: "approved",
      isAvailable: false,
    });

    const candidateIds = [items[3]!.id, items[4]!.id, String(extra._id)];
    const responses = await Promise.all(
      candidateIds.map((id) =>
        request(server)
          .patch(`/api/vendor/menu/${id}/availability`)
          .set("Authorization", `Bearer ${vendor.token}`)
          .send({ isAvailable: true }),
      ),
    );

    const succeeded = responses.filter((r) => r.status === 200);
    const limitRejected = responses.filter(
      (r) => r.status === 409 && r.body.error?.code === "FREE_ITEM_LIMIT_REACHED",
    );

    expect(succeeded).toHaveLength(1);
    expect(limitRejected).toHaveLength(2);

    const activeInDb = await MenuItemModel.countDocuments({
      vendorId: vendor.id,
      approvalStatus: "approved",
      isAvailable: true,
    });
    expect(activeInDb).toBe(FREE_ACTIVE_ITEM_LIMIT);
  });

  it("blocks deletion when item has order history and serializes delete vs order race", async () => {
    const vendor = await createAuthAccount(server, { role: "vendor", location: "Dhaka" });
    const customer = await createAuthAccount(server, { role: "customer" });

    // Case 1: Existing order prevents deletion.
    const itemWithOrder = await createMenuItem(vendor.id, { name: "Ordered Pizza" });
    await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(itemWithOrder._id),
        deliveryDate: futureDate(2),
        deliveryAddress: "24 Gulshan Avenue, Dhaka",
      })
      .expect(201);

    const blockedDelete = await request(server)
      .delete(`/api/vendor/menu/${itemWithOrder._id}`)
      .set("Authorization", `Bearer ${vendor.token}`)
      .expect(409);
    expect(blockedDelete.body.error.code).toBe("ITEM_HAS_ORDER_HISTORY");

    // Case 2: Concurrent delete vs order creation on the same item never allows both to succeed.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const raceItem = await createMenuItem(vendor.id, { name: `Race Pizza ${attempt}` });

      const [orderRes, deleteRes] = await Promise.all([
        request(server)
          .post("/api/orders")
          .set("Authorization", `Bearer ${customer.token}`)
          .send({
            itemId: String(raceItem._id),
            deliveryDate: futureDate(3 + attempt),
            deliveryAddress: "10 Dhanmondi Road, Dhaka",
          }),
        request(server)
          .delete(`/api/vendor/menu/${raceItem._id}`)
          .set("Authorization", `Bearer ${vendor.token}`),
      ]);

      const itemStillExists = (await MenuItemModel.findById(raceItem._id).lean()) !== null;
      const orderCount = await OrderModel.countDocuments({ itemId: raceItem._id });

      if (orderRes.status === 201) {
        expect(deleteRes.status).toBe(409);
        expect(deleteRes.body.error.code).toBe("ITEM_HAS_ORDER_HISTORY");
        expect(itemStillExists).toBe(true);
        expect(orderCount).toBe(1);
      } else {
        expect(orderRes.status).toBe(404);
        expect(deleteRes.status).toBe(204);
        expect(itemStillExists).toBe(false);
        expect(orderCount).toBe(0);
      }
    }
  });

  it("manages vendor order inbox, accept/reject decisions, overview stats, and admin rejection", async () => {
    const vendorA = await createAuthAccount(server, { role: "vendor", location: "Dhaka" });
    const vendorB = await createAuthAccount(server, { role: "vendor", location: "Dhaka" });
    const customer = await createAuthAccount(server, { role: "customer" });
    const admin = await createAuthAccount(server, { role: "admin" });

    const activeItem = await createMenuItem(vendorA.id, { name: "BBQ Chicken" });
    const pendingItem = await createMenuItem(vendorA.id, {
      name: "To Be Rejected",
      approvalStatus: "pending",
    });

    // Admin rejects pendingItem with reason; customer cannot order or see it.
    await request(server)
      .patch(`/api/admin/menu/${pendingItem._id}/reject`)
      .set("Authorization", `Bearer ${vendorA.token}`)
      .send({ reason: "Unauthorized" })
      .expect(403);

    const rejectedItem = await request(server)
      .patch(`/api/admin/menu/${pendingItem._id}/reject`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ reason: "Image is blurry and price is missing." })
      .expect(200);

    expect(rejectedItem.body.item).toMatchObject({
      approvalStatus: "rejected",
      status: "rejected",
      isAvailable: false,
      rejectionReason: "Image is blurry and price is missing.",
    });

    // Cannot reject a non-pending item.
    await request(server)
      .patch(`/api/admin/menu/${pendingItem._id}/reject`)
      .set("Authorization", `Bearer ${admin.token}`)
      .send({ reason: "Already rejected" })
      .expect(409);

    // Customer places two orders for activeItem on different dates.
    const order1 = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(activeItem._id),
        deliveryDate: futureDate(1),
        deliveryAddress: "House 5, Banani, Dhaka",
        message: "Extra chili flakes",
      })
      .expect(201);
    const order2 = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(activeItem._id),
        deliveryDate: futureDate(2),
        deliveryAddress: "House 5, Banani, Dhaka",
      })
      .expect(201);

    const order1Id = order1.body.order.id as string;
    const order2Id = order2.body.order.id as string;

    // Vendor B cannot inspect or decide Vendor A's orders.
    await request(server)
      .get(`/api/vendor/orders/${order1Id}`)
      .set("Authorization", `Bearer ${vendorB.token}`)
      .expect(404);
    await request(server)
      .patch(`/api/vendor/orders/${order1Id}/status`)
      .set("Authorization", `Bearer ${vendorB.token}`)
      .send({ status: "accepted" })
      .expect(404);

    // Vendor A accepts order1 and rejects order2.
    const accepted = await request(server)
      .patch(`/api/vendor/orders/${order1Id}/status`)
      .set("Authorization", `Bearer ${vendorA.token}`)
      .send({ status: "accepted" })
      .expect(200);
    expect(accepted.body.order.status).toBe("accepted");
    expect(accepted.body.order.acceptedAt).toBeTruthy();

    // Order cannot be decided twice.
    await request(server)
      .patch(`/api/vendor/orders/${order1Id}/status`)
      .set("Authorization", `Bearer ${vendorA.token}`)
      .send({ status: "rejected" })
      .expect(409);

    const rejectedOrder = await request(server)
      .patch(`/api/vendor/orders/${order2Id}/status`)
      .set("Authorization", `Bearer ${vendorA.token}`)
      .send({ status: "rejected" })
      .expect(200);
    expect(rejectedOrder.body.order.status).toBe("rejected");
    expect(rejectedOrder.body.order.rejectedAt).toBeTruthy();

    // Vendor overview reflects item and order statistics plus 7-day order series.
    const overview = await request(server)
      .get("/api/vendor/overview")
      .set("Authorization", `Bearer ${vendorA.token}`)
      .expect(200);

    expect(overview.body.items).toEqual({
      total: 2,
      active: 1,
      pending: 0,
      inactive: 0,
      rejected: 1,
    });
    expect(overview.body.orders).toEqual({
      total: 2,
      pending: 0,
      accepted: 1,
      rejected: 1,
      cancelled: 0,
    });
    expect(overview.body.plan).toMatchObject({
      subscriptionPlan: "free",
      isPremium: false,
      activeLimit: FREE_ACTIVE_ITEM_LIMIT,
      activeItemCount: 1,
    });
    expect(overview.body.ordersLast7Days).toHaveLength(7);
    const totalSeries = (overview.body.ordersLast7Days as Array<{ count: number }>).reduce(
      (sum, day) => sum + day.count,
      0,
    );
    expect(totalSeries).toBe(2);
  });
});
