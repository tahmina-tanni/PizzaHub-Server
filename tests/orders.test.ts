import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import { Types } from "mongoose";
import { createApp } from "../src/app.js";
import { OrderModel } from "../src/models/order.model.js";
import { buildOrderTimeline } from "../src/services/order.service.js";
import { clearBusinessData, startTestDatabase, stopTestDatabase } from "./helpers/database.js";
import {
  createAuthAccount,
  createBusinessUser,
  createMenuItem,
  futureDate,
} from "./helpers/accounts.js";

const DELIVERY_ADDRESS = "12 Test Road, Dhaka";

describe("Customer ordering, dashboard, and cancellation", () => {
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

  it("creates a pending order and ignores client-supplied ownership fields", async () => {
    const vendor = await createBusinessUser({
      role: "vendor",
      businessName: "Order Kitchen",
      location: "Dhaka",
    });
    const item = await createMenuItem(vendor._id, {
      name: "Order Pizza",
      price: 650,
      category: "beverages-desserts",
    });
    const customer = await createAuthAccount(server, { role: "customer" });
    const other = await createAuthAccount(server, { role: "customer" });

    const response = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(item._id),
        deliveryDate: futureDate(2),
        deliveryAddress: DELIVERY_ADDRESS,
        message: "Ring the bell",
        customerId: other.id,
        vendorId: other.id,
        status: "accepted",
        role: "admin",
      })
      .expect(201);

    expect(response.body.order).toMatchObject({
      status: "pending",
      deliveryAddress: DELIVERY_ADDRESS,
      message: "Ring the bell",
      item: {
        id: String(item._id),
        name: "Order Pizza",
        price: 650,
        category: "beverages-desserts",
      },
      vendor: { id: String(vendor._id), name: "Order Kitchen", location: "Dhaka" },
    });

    const stored = await OrderModel.findById(response.body.order.id).lean();
    expect(stored).not.toBeNull();
    expect(String(stored!.customerId)).toBe(customer.id);
    expect(String(stored!.vendorId)).toBe(String(vendor._id));
    expect(stored!.status).toBe("pending");
  });

  it("only allows authenticated customers to create orders", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    const item = await createMenuItem(vendor._id);
    const vendorAccount = await createAuthAccount(server, { role: "vendor" });
    const adminAccount = await createAuthAccount(server, { role: "admin" });

    const body = {
      itemId: String(item._id),
      deliveryDate: futureDate(2),
      deliveryAddress: DELIVERY_ADDRESS,
    };

    await request(server).post("/api/orders").send(body).expect(401);
    await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${vendorAccount.token}`)
      .send(body)
      .expect(403);
    await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${adminAccount.token}`)
      .send(body)
      .expect(403);
  });

  it("prevents a customer from ordering their own item", async () => {
    const customer = await createAuthAccount(server, { role: "customer" });
    const ownItem = await createMenuItem(customer.id);

    const response = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(ownItem._id),
        deliveryDate: futureDate(1),
        deliveryAddress: DELIVERY_ADDRESS,
      })
      .expect(403);

    expect(response.body.error.code).toBe("SELF_ORDER");
  });

  it("prevents duplicate active orders for the same item and delivery date", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    const item = await createMenuItem(vendor._id);
    const customer = await createAuthAccount(server, { role: "customer" });
    const date = futureDate(3);

    const payload = {
      itemId: String(item._id),
      deliveryDate: date,
      deliveryAddress: DELIVERY_ADDRESS,
    };

    await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send(payload)
      .expect(201);

    const duplicate = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send(payload)
      .expect(409);
    expect(duplicate.body.error.code).toBe("DUPLICATE_ORDER");

    // The rule is per delivery date, so the next date is allowed.
    await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ ...payload, deliveryDate: futureDate(4) })
      .expect(201);
  });

  it("rejects invalid, unavailable, blocked-vendor, and past-date orders", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    const blockedVendor = await createBusinessUser({
      role: "vendor",
      location: "Dhaka",
      isBlocked: true,
    });
    const customer = await createAuthAccount(server, { role: "customer" });
    const activeItem = await createMenuItem(vendor._id);
    const pendingItem = await createMenuItem(vendor._id, { approvalStatus: "pending" });
    const inactiveItem = await createMenuItem(vendor._id, { isAvailable: false });
    const blockedItem = await createMenuItem(blockedVendor._id);

    const base = {
      itemId: String(activeItem._id),
      deliveryDate: futureDate(2),
      deliveryAddress: DELIVERY_ADDRESS,
    };

    const invalidId = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ ...base, itemId: "not-an-object-id" })
      .expect(400);
    expect(invalidId.body.error.code).toBe("VALIDATION_ERROR");

    const unknown = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ ...base, itemId: new Types.ObjectId().toString() })
      .expect(404);
    expect(unknown.body.error.code).toBe("ITEM_NOT_FOUND");

    for (const itemId of [pendingItem._id, inactiveItem._id, blockedItem._id]) {
      const response = await request(server)
        .post("/api/orders")
        .set("Authorization", `Bearer ${customer.token}`)
        .send({ ...base, itemId: String(itemId) });
      expect([409]).toContain(response.status);
    }

    const blockedResponse = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ ...base, itemId: String(blockedItem._id) })
      .expect(409);
    expect(blockedResponse.body.error.code).toBe("VENDOR_UNAVAILABLE");

    const pastDate = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({ ...base, deliveryDate: futureDate(-1) })
      .expect(400);
    expect(pastDate.body.error.code).toBe("DELIVERY_DATE_IN_PAST");
  });

  it("returns only the customer's own orders with correct statistics", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    const itemA = await createMenuItem(vendor._id, { name: "A" });
    const itemB = await createMenuItem(vendor._id, { name: "B" });
    const itemC = await createMenuItem(vendor._id, { name: "C" });
    const itemD = await createMenuItem(vendor._id, { name: "D" });

    const customer = await createAuthAccount(server, { role: "customer" });
    const otherCustomer = await createAuthAccount(server, { role: "customer" });

    async function order(token: string, itemId: Types.ObjectId, days: number) {
      const response = await request(server)
        .post("/api/orders")
        .set("Authorization", `Bearer ${token}`)
        .send({
          itemId: String(itemId),
          deliveryDate: futureDate(days),
          deliveryAddress: DELIVERY_ADDRESS,
        })
        .expect(201);
      return response.body.order.id as string;
    }

    const pendingId = await order(customer.token, itemA._id, 1);
    const acceptedId = await order(customer.token, itemB._id, 2);
    const rejectedId = await order(customer.token, itemC._id, 3);
    const otherOrderId = await order(otherCustomer.token, itemD._id, 4);

    await OrderModel.updateOne(
      { _id: acceptedId },
      { $set: { status: "accepted", acceptedAt: new Date() } },
    );
    await OrderModel.updateOne(
      { _id: rejectedId },
      { $set: { status: "rejected", rejectedAt: new Date() } },
    );

    const list = await request(server)
      .get("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .expect(200);

    expect(list.body.orders).toHaveLength(3);
    expect(
      list.body.orders.map((order: { id: string }) => order.id).sort(),
    ).toEqual([pendingId, acceptedId, rejectedId].sort());
    expect(list.body.stats).toEqual({
      total: 3,
      pending: 1,
      accepted: 1,
      rejected: 1,
      cancelled: 0,
    });

    await request(server)
      .get(`/api/orders/${otherOrderId}`)
      .set("Authorization", `Bearer ${customer.token}`)
      .expect(404);
    await request(server)
      .get(`/api/orders/${pendingId}`)
      .set("Authorization", `Bearer ${otherCustomer.token}`)
      .expect(404);
  });

  it("cancels only the customer's own pending orders", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    const item = await createMenuItem(vendor._id);
    const acceptedItem = await createMenuItem(vendor._id);
    const customer = await createAuthAccount(server, { role: "customer" });
    const otherCustomer = await createAuthAccount(server, { role: "customer" });

    const created = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(item._id),
        deliveryDate: futureDate(2),
        deliveryAddress: DELIVERY_ADDRESS,
      })
      .expect(201);

    const orderId = created.body.order.id as string;

    await request(server)
      .patch(`/api/orders/${orderId}/cancel`)
      .set("Authorization", `Bearer ${otherCustomer.token}`)
      .expect(404);

    const cancelled = await request(server)
      .patch(`/api/orders/${orderId}/cancel`)
      .set("Authorization", `Bearer ${customer.token}`)
      .expect(200);

    expect(cancelled.body.order.status).toBe("cancelled");
    expect(cancelled.body.order.cancelledAt).toBeTruthy();
    expect(cancelled.body.order.timeline.at(-1)).toMatchObject({
      key: "cancelled",
      state: "completed",
    });

    const secondCancel = await request(server)
      .patch(`/api/orders/${orderId}/cancel`)
      .set("Authorization", `Bearer ${customer.token}`)
      .expect(409);
    expect(secondCancel.body.error.code).toBe("ORDER_NOT_PENDING");

    const accepted = await request(server)
      .post("/api/orders")
      .set("Authorization", `Bearer ${customer.token}`)
      .send({
        itemId: String(acceptedItem._id),
        deliveryDate: futureDate(5),
        deliveryAddress: DELIVERY_ADDRESS,
      })
      .expect(201);

    await OrderModel.updateOne(
      { _id: accepted.body.order.id },
      { $set: { status: "accepted", acceptedAt: new Date() } },
    );

    const acceptedCancel = await request(server)
      .patch(`/api/orders/${accepted.body.order.id}/cancel`)
      .set("Authorization", `Bearer ${customer.token}`)
      .expect(409);
    expect(acceptedCancel.body.error.code).toBe("ORDER_NOT_PENDING");
  });

  it("builds the status timeline from stored timestamps", () => {
    const createdAt = new Date("2026-01-01T10:00:00.000Z");
    const acceptedAt = new Date("2026-01-01T11:00:00.000Z");
    const rejectedAt = new Date("2026-01-01T12:00:00.000Z");
    const cancelledAt = new Date("2026-01-01T13:00:00.000Z");

    const base = {
      createdAt,
      acceptedAt: null,
      rejectedAt: null,
      cancelledAt: null,
    };

    const pending = buildOrderTimeline({ ...base, status: "pending" });
    expect(pending.map((step) => [step.key, step.state])).toEqual([
      ["placed", "completed"],
      ["pending", "current"],
      ["accepted", "upcoming"],
      ["rejected", "upcoming"],
    ]);

    const accepted = buildOrderTimeline({
      ...base,
      acceptedAt,
      status: "accepted",
    });
    expect(accepted.map((step) => step.key)).toEqual(["placed", "pending", "accepted"]);
    expect(accepted.at(-1)).toMatchObject({
      at: acceptedAt.toISOString(),
      state: "completed",
    });

    const rejected = buildOrderTimeline({
      ...base,
      rejectedAt,
      status: "rejected",
    });
    expect(rejected.map((step) => step.key)).toEqual(["placed", "pending", "rejected"]);
    expect(rejected.at(-1)).toMatchObject({
      at: rejectedAt.toISOString(),
      state: "completed",
    });

    const cancelled = buildOrderTimeline({
      ...base,
      cancelledAt,
      status: "cancelled",
    });
    expect(cancelled.map((step) => step.key)).toEqual(["placed", "pending", "cancelled"]);
    expect(cancelled.at(-1)).toMatchObject({
      at: cancelledAt.toISOString(),
      state: "completed",
    });
  });
});
