import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { ObjectId } from "mongodb";
import type { Express } from "express";
import { createApp } from "../src/app.js";
import { getMongo } from "../src/lib/db.js";
import { MenuItemModel } from "../src/models/menu-item.model.js";
import { OrderModel } from "../src/models/order.model.js";
import { TransactionModel } from "../src/models/transaction.model.js";
import { UserModel } from "../src/models/user.model.js";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/database.js";

const ORIGIN = "http://localhost:3000";

describe("Better Auth collection mapping and shared user references", () => {
  let app: Express;
  let vendorId = "";
  let customerId = "";
  let itemId = new ObjectId();

  beforeAll(async () => {
    await startTestDatabase();
    app = createApp();
    await clearTestDatabase();
  });

  afterAll(async () => {
    await stopTestDatabase();
  });

  function signUp(body: Record<string, unknown>) {
    return request(app)
      .post("/api/auth/sign-up/email")
      .set("Origin", ORIGIN)
      .send(body);
  }

  it("creates the plural users collection and never a singular user collection", async () => {
    const vendorEmail = `vendor-${Date.now()}@example.com`;
    const customerEmail = `customer-${Date.now()}@example.com`;

    const vendorResponse = await signUp({
      email: vendorEmail,
      password: "VendorPass123!",
      name: "Vendor Owner",
      role: "vendor",
      businessName: "Vendor Pizza",
    }).expect(200);

    const customerResponse = await signUp({
      email: customerEmail,
      password: "CustomerPass123!",
      name: "Customer One",
      role: "customer",
    }).expect(200);

    expect(typeof vendorResponse.body.user.id).toBe("string");
    expect(vendorResponse.body.user.role).toBe("vendor");
    expect(customerResponse.body.user.role).toBe("customer");

    vendorId = vendorResponse.body.user.id;
    customerId = customerResponse.body.user.id;

    const { db } = getMongo();
    const collectionNames = (await db.listCollections().toArray()).map(
      (collection) => collection.name,
    );

    expect(collectionNames).toContain("users");
    expect(collectionNames).not.toContain("user");
    expect(collectionNames).not.toContain("menuitems");

    expect(UserModel.collection.name).toBe("users");
    expect(MenuItemModel.collection.name).toBe("menuItems");
    expect(OrderModel.collection.name).toBe("orders");
    expect(TransactionModel.collection.name).toBe("transactions");

    const rawUser = await db.collection("users").findOne({ email: vendorEmail });
    expect(rawUser).not.toBeNull();
    expect(rawUser?._id).toBeInstanceOf(ObjectId);
    expect(rawUser?._id.toString()).toBe(vendorId);

    const usersWithEmail = await db.collection("users").countDocuments({ email: vendorEmail });
    expect(usersWithEmail).toBe(1);
  });

  it("stores business references against the same Better Auth user _id", async () => {
    const menuItem = await MenuItemModel.create({
      vendorId,
      name: "Reference Pizza",
      description: "Shared user reference test",
      price: 450,
      category: "classic-pizza",
      imageUrl: "https://example.com/pizza.png",
      approvalStatus: "approved",
      isAvailable: true,
      approvedAt: new Date(),
    });
    itemId = menuItem._id;

    const order = await OrderModel.create({
      customerId,
      vendorId,
      itemId,
      deliveryDate: new Date("2026-12-20T15:30:00.000Z"),
      deliveryAddress: "12 Test Street, Dhaka",
      message: "Extra napkins",
    });

    const transaction = await TransactionModel.create({
      vendorId,
      plan: "premium",
      amount: 999,
      currency: "BDT",
      status: "succeeded",
      paidAt: new Date(),
    });

    const populatedMenu = await MenuItemModel.findById(menuItem._id)
      .populate("vendorId")
      .lean();
    const populatedOrder = await OrderModel.findById(order._id)
      .populate("customerId")
      .populate("vendorId")
      .populate("itemId")
      .lean();
    const populatedTransaction = await TransactionModel.findById(transaction._id)
      .populate("vendorId")
      .lean();

    expect((populatedMenu?.vendorId as { _id: ObjectId })._id.toString()).toBe(vendorId);
    expect((populatedOrder?.customerId as { _id: ObjectId })._id.toString()).toBe(customerId);
    expect((populatedOrder?.vendorId as { _id: ObjectId })._id.toString()).toBe(vendorId);
    expect((populatedOrder?.itemId as { _id: ObjectId })._id.toString()).toBe(
      itemId.toString(),
    );
    expect((populatedTransaction?.vendorId as { _id: ObjectId })._id.toString()).toBe(
      vendorId,
    );

    const { db } = getMongo();
    const userCount = await db.collection("users").countDocuments({});
    expect(userCount).toBe(2);
  });

  it("derives the four menu statuses from approvalStatus and isAvailable", async () => {
    const base = {
      vendorId,
      name: "Status Pizza",
      description: "Status mapping",
      price: 300,
      category: "classic-pizza" as const,
      imageUrl: "https://example.com/status.png",
    };

    const pending = await MenuItemModel.create({ ...base, approvalStatus: "pending" });
    const approved = await MenuItemModel.create({
      ...base,
      approvalStatus: "approved",
      isAvailable: true,
    });
    const inactive = await MenuItemModel.create({
      ...base,
      approvalStatus: "approved",
      isAvailable: false,
    });
    const rejected = await MenuItemModel.create({ ...base, approvalStatus: "rejected" });

    expect(pending.status).toBe("pending");
    expect(approved.status).toBe("approved");
    expect(inactive.status).toBe("inactive");
    expect(rejected.status).toBe("rejected");
  });

  it("normalizes delivery dates and enforces one active order per item and date", async () => {
    const deliveryDate = new Date("2026-12-24T18:45:00.000Z");
    const first = await OrderModel.create({
      customerId,
      vendorId,
      itemId,
      deliveryDate,
      deliveryAddress: "12 Test Street, Dhaka",
    });

    expect(first.deliveryDate.toISOString()).toBe("2026-12-24T00:00:00.000Z");

    await expect(
      OrderModel.create({
        customerId,
        vendorId,
        itemId,
        deliveryDate: new Date("2026-12-24T09:00:00.000Z"),
        deliveryAddress: "12 Test Street, Dhaka",
      }),
    ).rejects.toMatchObject({ code: 11000 });

    first.status = "cancelled";
    first.cancelledAt = new Date();
    await first.save();

    const replacement = await OrderModel.create({
      customerId,
      vendorId,
      itemId,
      deliveryDate: new Date("2026-12-24T23:59:00.000Z"),
      deliveryAddress: "12 Test Street, Dhaka",
    });
    expect(replacement.deliveryDate.toISOString()).toBe("2026-12-24T00:00:00.000Z");
  });
});
