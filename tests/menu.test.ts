import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import {
  MENU_CATEGORIES,
  MENU_CATEGORY_VALUES,
  type MenuCategory,
} from "../src/config/constants.js";
import { MenuItemModel } from "../src/models/menu-item.model.js";
import { UserModel } from "../src/models/user.model.js";
import { clearBusinessData, startTestDatabase, stopTestDatabase } from "./helpers/database.js";
import {
  createAuthAccount,
  createBusinessUser,
  createMenuItem,
} from "./helpers/accounts.js";

describe("Public menu browsing", () => {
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

  it("returns only approved, available items from non-blocked vendors", async () => {
    const activeVendor = await createBusinessUser({
      role: "vendor",
      businessName: "Active Kitchen",
      location: "Dhaka",
    });
    const blockedVendor = await createBusinessUser({
      role: "vendor",
      businessName: "Blocked Kitchen",
      location: "Dhaka",
      isBlocked: true,
    });

    await createMenuItem(activeVendor._id, { name: "Visible Pizza" });
    await createMenuItem(activeVendor._id, { name: "Pending Pizza", approvalStatus: "pending" });
    await createMenuItem(activeVendor._id, { name: "Inactive Pizza", isAvailable: false });
    await createMenuItem(blockedVendor._id, { name: "Blocked Pizza" });

    const response = await request(server).get("/api/menu").expect(200);

    expect(response.body.items).toHaveLength(1);
    expect(response.body.items[0].name).toBe("Visible Pizza");
    expect(response.body.items[0].vendor).toEqual({
      id: String(activeVendor._id),
      name: "Active Kitchen",
      location: "Dhaka",
      isPremium: false,
    });
    expect(response.body.pagination.total).toBe(1);
  });

  it("filters by item name, category, and vendor location", async () => {
    const dhakaVendor = await createBusinessUser({
      role: "vendor",
      businessName: "Dhaka Oven",
      location: "Dhaka",
    });
    const chattogramVendor = await createBusinessUser({
      role: "vendor",
      businessName: "Chattogram Slice",
      location: "Chattogram",
    });

    await createMenuItem(dhakaVendor._id, {
      name: "Pepperoni Feast",
      category: "classic-pizza",
      price: 800,
    });
    await createMenuItem(dhakaVendor._id, {
      name: "Veggie Supreme",
      category: "vegetarian-pizzas",
      price: 950,
    });
    await createMenuItem(chattogramVendor._id, {
      name: "Chicken Combo",
      category: "meat-lovers",
      price: 1200,
    });

    const bySearch = await request(server)
      .get("/api/menu")
      .query({ search: "pepper" })
      .expect(200);
    expect(bySearch.body.items.map((item: { name: string }) => item.name)).toEqual([
      "Pepperoni Feast",
    ]);

    const byCategory = await request(server)
      .get("/api/menu")
      .query({ category: "vegetarian-pizzas" })
      .expect(200);
    expect(byCategory.body.items.map((item: { name: string }) => item.name)).toEqual([
      "Veggie Supreme",
    ]);

    const byLocation = await request(server)
      .get("/api/menu")
      .query({ location: "chattogram" })
      .expect(200);
    expect(byLocation.body.items.map((item: { name: string }) => item.name)).toEqual([
      "Chicken Combo",
    ]);

    const combined = await request(server)
      .get("/api/menu")
      .query({ search: "supreme", category: "vegetarian-pizzas", location: "Dhaka" })
      .expect(200);
    expect(combined.body.items).toHaveLength(1);
  });

  it("prefers item-level location over vendor fallback when filtering and displaying", async () => {
    const dhakaVendor = await createBusinessUser({
      role: "vendor",
      businessName: "Dhaka Kitchen",
      location: "Dhaka",
    });

    await MenuItemModel.create({
      vendorId: dhakaVendor._id,
      name: "Sylhet Branch Special",
      description: "Baked in Sylhet branch",
      price: 720,
      category: "classic-pizza",
      location: "Sylhet",
      imageUrl: "https://i.ibb.co/test/sylhet.png",
      approvalStatus: "approved",
      isAvailable: true,
      approvedAt: new Date(),
    });
    await createMenuItem(dhakaVendor._id, { name: "Dhaka Fallback Pizza" });

    const sylhetRes = await request(server)
      .get("/api/menu")
      .query({ location: "sylhet" })
      .expect(200);
    expect(sylhetRes.body.items).toHaveLength(1);
    expect(sylhetRes.body.items[0].name).toBe("Sylhet Branch Special");
    expect(sylhetRes.body.items[0].location).toBe("Sylhet");

    const dhakaRes = await request(server)
      .get("/api/menu")
      .query({ location: "dhaka" })
      .expect(200);
    expect(dhakaRes.body.items.map((item: { name: string }) => item.name)).toEqual([
      "Dhaka Fallback Pizza",
    ]);
    expect(dhakaRes.body.items[0].location).toBe("Dhaka");
  });

  it("sorts items by price ascending and descending", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    await createMenuItem(vendor._id, { name: "Mid", price: 600 });
    await createMenuItem(vendor._id, { name: "Low", price: 300 });
    await createMenuItem(vendor._id, { name: "High", price: 900 });

    const ascending = await request(server)
      .get("/api/menu")
      .query({ sort: "price_asc" })
      .expect(200);
    expect(ascending.body.items.map((item: { price: number }) => item.price)).toEqual([
      300, 600, 900,
    ]);

    const descending = await request(server)
      .get("/api/menu")
      .query({ sort: "price_desc" })
      .expect(200);
    expect(descending.body.items.map((item: { price: number }) => item.price)).toEqual([
      900, 600, 300,
    ]);
  });

  it("paginates results with stable metadata", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    for (let index = 0; index < 5; index += 1) {
      await createMenuItem(vendor._id, { name: `Item ${index}`, price: 100 + index });
    }

    const firstPage = await request(server)
      .get("/api/menu")
      .query({ limit: 2, page: 1, sort: "price_asc" })
      .expect(200);

    expect(firstPage.body.items).toHaveLength(2);
    expect(firstPage.body.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 5,
      totalPages: 3,
      hasNext: true,
      hasPrevious: false,
    });

    const lastPage = await request(server)
      .get("/api/menu")
      .query({ limit: 2, page: 3, sort: "price_asc" })
      .expect(200);

    expect(lastPage.body.items).toHaveLength(1);
    expect(lastPage.body.pagination.hasNext).toBe(false);
    expect(lastPage.body.pagination.hasPrevious).toBe(true);
  });

  it("requires authentication for details and allows every authenticated role", async () => {
    const vendor = await createBusinessUser({
      role: "vendor",
      businessName: "Detail Kitchen",
      location: "Sylhet",
    });
    const item = await createMenuItem(vendor._id, {
      name: "Detail Pizza",
      price: 777,
      category: "sides",
    });

    const anonymous = await request(server).get(`/api/menu/${item._id}`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe("UNAUTHENTICATED");

    const customer = await createAuthAccount(server, { role: "customer" });
    const vendorAccount = await createAuthAccount(server, { role: "vendor" });
    const admin = await createAuthAccount(server, { role: "admin" });

    for (const account of [customer, vendorAccount, admin]) {
      const response = await request(server)
        .get(`/api/menu/${item._id}`)
        .set("Authorization", `Bearer ${account.token}`)
        .expect(200);

      expect(response.body.item).toMatchObject({
        id: String(item._id),
        name: "Detail Pizza",
        price: 777,
        category: "sides",
        vendor: {
          id: String(vendor._id),
          name: "Detail Kitchen",
          location: "Sylhet",
        },
      });
    }
  });

  it("hides unknown, pending, unavailable, and blocked-vendor items", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    const blockedVendor = await createBusinessUser({
      role: "vendor",
      location: "Dhaka",
      isBlocked: true,
    });
    const customer = await createAuthAccount(server, { role: "customer" });
    const auth = (path: string) =>
      request(server).get(path).set("Authorization", `Bearer ${customer.token}`);

    const pending = await createMenuItem(vendor._id, { approvalStatus: "pending" });
    const inactive = await createMenuItem(vendor._id, { isAvailable: false });
    const blocked = await createMenuItem(blockedVendor._id);

    await auth("/api/menu/not-an-object-id").expect(404);
    await auth(`/api/menu/${new Date().getTime()}000000000000`).expect(404);
    await auth(`/api/menu/${pending._id}`).expect(404);
    await auth(`/api/menu/${inactive._id}`).expect(404);
    await auth(`/api/menu/${blocked._id}`).expect(404);
  });

  it("rejects invalid filter and sort values", async () => {
    await request(server).get("/api/menu").query({ category: "burgers" }).expect(400);
    await request(server).get("/api/menu").query({ sort: "popular" }).expect(400);
    await request(server).get("/api/menu").query({ page: 0 }).expect(400);
  });

  it("exposes exactly the six required categories in order", () => {
    expect(MENU_CATEGORIES.map((category) => category.value)).toEqual([
      "classic-pizza",
      "vegetarian-pizzas",
      "meat-lovers",
      "gourmet-pizza",
      "sides",
      "beverages-desserts",
    ]);
    expect(MENU_CATEGORIES.map((category) => category.label)).toEqual([
      "Classic Pizzas",
      "Vegetarian Pizzas",
      "Meat Lovers",
      "Specialty / Gourmet Pizzas",
      "Sides & Appetizers",
      "Beverages & Desserts",
    ]);
    expect(MENU_CATEGORY_VALUES).toHaveLength(6);
    expect(new Set(MENU_CATEGORY_VALUES).size).toBe(6);
  });

  it("filters by every supported category", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });
    for (const category of MENU_CATEGORY_VALUES) {
      await createMenuItem(vendor._id, { name: `Item ${category}`, category });
    }

    for (const category of MENU_CATEGORY_VALUES) {
      const response = await request(server)
        .get("/api/menu")
        .query({ category })
        .expect(200);

      expect(response.body.items).toHaveLength(1);
      expect(response.body.items[0].category).toBe(category);
    }
  });

  it("rejects legacy and unknown category query values", async () => {
    for (const category of ["drinks", "desserts", "combos", "burgers"]) {
      const response = await request(server)
        .get("/api/menu")
        .query({ category })
        .expect(400);

      expect(response.body.error.code).toBe("VALIDATION_ERROR");
      expect(response.body.error.details).toContainEqual(
        expect.objectContaining({ path: "category" }),
      );
    }
  });

  it("rejects legacy category values at the model layer", async () => {
    const vendor = await createBusinessUser({ role: "vendor", location: "Dhaka" });

    for (const legacy of ["drinks", "desserts", "combos"]) {
      await expect(
        MenuItemModel.create({
          vendorId: vendor._id,
          name: `Legacy ${legacy}`,
          description: "Legacy category",
          price: 500,
          category: legacy as MenuCategory,
          imageUrl: "https://example.com/pizza.png",
          approvalStatus: "approved",
          isAvailable: true,
        }),
      ).rejects.toThrow(/category/);
    }

    const current = await createMenuItem(vendor._id, { category: "beverages-desserts" });
    expect(current.category).toBe("beverages-desserts");
  });

  it("exposes vendor isPremium status and downgrades expired Premium vendors on public reads", async () => {
    const activePremiumVendor = await createBusinessUser({
      role: "vendor",
      businessName: "Crown Oven",
      location: "Dhaka",
      plan: "premium",
    });
    await UserModel.updateOne(
      { _id: activePremiumVendor._id },
      { $set: { subscriptionExpiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) } },
    );

    const expiredVendor = await createBusinessUser({
      role: "vendor",
      businessName: "Expired Oven",
      location: "Dhaka",
      plan: "premium",
    });
    await UserModel.updateOne(
      { _id: expiredVendor._id },
      { $set: { subscriptionExpiresAt: new Date(Date.now() - 60_000) } },
    );

    const blockedPremiumVendor = await createBusinessUser({
      role: "vendor",
      businessName: "Blocked Crown",
      location: "Dhaka",
      isBlocked: true,
      plan: "premium",
    });
    await UserModel.updateOne(
      { _id: blockedPremiumVendor._id },
      { $set: { subscriptionExpiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000) } },
    );

    const premiumItem = await createMenuItem(activePremiumVendor._id, {
      name: "Royal Truffle Pie",
    });

    const expiredItems = [];
    for (let index = 0; index < 5; index += 1) {
      const created = await MenuItemModel.create({
        vendorId: expiredVendor._id,
        name: `Expired Pie ${index}`,
        description: "Test expired vendor item",
        price: 500 + index,
        category: "classic-pizza",
        imageUrl: "https://example.com/pizza.png",
        approvalStatus: "approved",
        isAvailable: true,
        approvedAt: new Date(Date.UTC(2026, 0, index + 1)),
      });
      expiredItems.push(created);
    }

    await createMenuItem(blockedPremiumVendor._id, { name: "Blocked Crown Pie" });

    const customer = await createAuthAccount(server, { role: "customer" });

    const publicList = await request(server).get("/api/menu").expect(200);
    const returnedNames = publicList.body.items.map((item: { name: string }) => item.name);
    expect(returnedNames).toContain("Royal Truffle Pie");
    expect(returnedNames).not.toContain("Blocked Crown Pie");
    // Only the 3 newest active items remain for the expired vendor + 1 active premium item = 4 total.
    expect(publicList.body.items).toHaveLength(4);
    expect(returnedNames).not.toContain("Expired Pie 0");
    expect(returnedNames).not.toContain("Expired Pie 1");
    expect(returnedNames).toContain("Expired Pie 2");
    expect(returnedNames).toContain("Expired Pie 3");
    expect(returnedNames).toContain("Expired Pie 4");

    const crownEntry = publicList.body.items.find(
      (item: { name: string }) => item.name === "Royal Truffle Pie",
    );
    const expiredEntry = publicList.body.items.find(
      (item: { name: string }) => item.name === "Expired Pie 4",
    );
    expect(crownEntry.vendor.isPremium).toBe(true);
    expect(expiredEntry.vendor.isPremium).toBe(false);

    const reloadedExpired = await UserModel.findById(expiredVendor._id).lean();
    expect(reloadedExpired?.subscriptionPlan).toBe("free");
    expect(reloadedExpired?.subscriptionExpiresAt).toBeNull();

    const detail = await request(server)
      .get(`/api/menu/${premiumItem._id}`)
      .set("Authorization", `Bearer ${customer.token}`)
      .expect(200);
    expect(detail.body.item.vendor.isPremium).toBe(true);

    // Deactivated excess item from expired vendor is no longer publicly fetchable.
    await request(server)
      .get(`/api/menu/${expiredItems[0]!._id}`)
      .set("Authorization", `Bearer ${customer.token}`)
      .expect(404);
  });
});
