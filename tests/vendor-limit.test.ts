import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { FREE_ACTIVE_ITEM_LIMIT } from "../src/config/constants.js";
import { VendorLimitError } from "../src/lib/errors.js";
import { MenuItemModel } from "../src/models/menu-item.model.js";
import { UserModel, type UserDocument } from "../src/models/user.model.js";
import {
  approveMenuItem,
  enforceFreeLimitOnDowngrade,
  getActiveItemCount,
  isPremiumVendor,
  setMenuItemAvailability,
  setMenuItemStatusByAdmin,
  syncExpiredVendorSubscription,
} from "../src/services/vendor-limit.service.js";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "./helpers/database.js";

let sequence = 0;

async function createUser(options: {
  role: "vendor" | "admin";
  plan?: "free" | "premium";
  expiresAt?: Date | null;
}): Promise<UserDocument> {
  sequence += 1;
  return UserModel.create({
    _id: new Types.ObjectId(),
    name: `User ${sequence}`,
    email: `user-${sequence}-${Date.now()}@example.com`,
    emailVerified: true,
    role: options.role,
    isBlocked: false,
    businessName: options.role === "vendor" ? `Kitchen ${sequence}` : null,
    subscriptionPlan: options.plan ?? "free",
    subscriptionExpiresAt: options.expiresAt ?? null,
  });
}

async function createItem(
  vendorId: Types.ObjectId,
  overrides: {
    approvalStatus?: "pending" | "approved" | "rejected";
    isAvailable?: boolean;
    approvedAt?: Date;
    name?: string;
  } = {},
) {
  sequence += 1;
  return MenuItemModel.create({
    vendorId,
    name: overrides.name ?? `Pizza ${sequence}`,
    description: "Test menu item",
    price: 500,
    category: "classic-pizza",
    imageUrl: "https://example.com/pizza.png",
    approvalStatus: overrides.approvalStatus ?? "approved",
    isAvailable: overrides.isAvailable ?? true,
    approvedAt:
      overrides.approvalStatus === "approved" || !overrides.approvalStatus
        ? (overrides.approvedAt ?? new Date())
        : null,
  });
}

describe("Free vendor active-item limit", () => {
  beforeAll(async () => {
    await startTestDatabase();
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  afterAll(async () => {
    await stopTestDatabase();
  });

  it("allows admin approval of a fourth item but stores it as inactive", async () => {
    const admin = await createUser({ role: "admin" });
    const vendor = await createUser({ role: "vendor", plan: "free" });

    for (let index = 0; index < FREE_ACTIVE_ITEM_LIMIT; index += 1) {
      await createItem(vendor._id, {
        approvedAt: new Date(Date.UTC(2026, 0, index + 1)),
      });
    }

    const fourth = await createItem(vendor._id, { approvalStatus: "pending" });

    const approved = await approveMenuItem(fourth._id, admin._id);

    expect(approved.approvalStatus).toBe("approved");
    expect(approved.isAvailable).toBe(false);
    expect(approved.status).toBe("inactive");
    expect(await getActiveItemCount(vendor._id)).toBe(FREE_ACTIVE_ITEM_LIMIT);
  });

  it("does not let a Free vendor activate a fourth approved item", async () => {
    const vendor = await createUser({ role: "vendor", plan: "free" });

    for (let index = 0; index < FREE_ACTIVE_ITEM_LIMIT; index += 1) {
      await createItem(vendor._id, {
        approvedAt: new Date(Date.UTC(2026, 0, index + 1)),
      });
    }
    const inactive = await createItem(vendor._id, { isAvailable: false });

    await expect(
      setMenuItemAvailability({
        itemId: inactive._id,
        vendorId: vendor._id,
        isAvailable: true,
      }),
    ).rejects.toBeInstanceOf(VendorLimitError);

    expect(await getActiveItemCount(vendor._id)).toBe(FREE_ACTIVE_ITEM_LIMIT);
  });

  it("allows activating another approved item after one is deactivated", async () => {
    const vendor = await createUser({ role: "vendor", plan: "free" });

    const activeItems = [];
    for (let index = 0; index < FREE_ACTIVE_ITEM_LIMIT; index += 1) {
      activeItems.push(
        await createItem(vendor._id, {
          approvedAt: new Date(Date.UTC(2026, 0, index + 1)),
        }),
      );
    }
    const inactive = await createItem(vendor._id, { isAvailable: false });

    await setMenuItemAvailability({
      itemId: activeItems[0]!._id,
      vendorId: vendor._id,
      isAvailable: false,
    });

    const activated = await setMenuItemAvailability({
      itemId: inactive._id,
      vendorId: vendor._id,
      isAvailable: true,
    });

    expect(activated.isAvailable).toBe(true);
    expect(await getActiveItemCount(vendor._id)).toBe(FREE_ACTIVE_ITEM_LIMIT);
  });

  it("never exceeds three active items under concurrent activation", async () => {
    const vendor = await createUser({ role: "vendor", plan: "free" });
    const items = [];

    for (let index = 0; index < 6; index += 1) {
      items.push(await createItem(vendor._id, { isAvailable: false }));
    }

    const results = await Promise.allSettled(
      items.map((item) =>
        setMenuItemAvailability({
          itemId: item._id,
          vendorId: vendor._id,
          isAvailable: true,
        }),
      ),
    );

    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );

    expect(fulfilled).toHaveLength(FREE_ACTIVE_ITEM_LIMIT);
    expect(rejected).toHaveLength(items.length - FREE_ACTIVE_ITEM_LIMIT);
    expect(
      rejected.every(
        (result) =>
          result.reason instanceof VendorLimitError ||
          result.reason?.code === "FREE_ITEM_LIMIT_REACHED",
      ),
    ).toBe(true);
    expect(await getActiveItemCount(vendor._id)).toBe(FREE_ACTIVE_ITEM_LIMIT);
  });

  it("allows a Premium vendor to activate more than three items", async () => {
    const vendor = await createUser({
      role: "vendor",
      plan: "premium",
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    const items = [];
    for (let index = 0; index < 5; index += 1) {
      items.push(await createItem(vendor._id, { isAvailable: false }));
    }

    for (const item of items) {
      await setMenuItemAvailability({
        itemId: item._id,
        vendorId: vendor._id,
        isAvailable: true,
      });
    }

    expect(await getActiveItemCount(vendor._id)).toBe(5);
  });

  it("keeps a Premium approval active when the vendor is under the free limit", async () => {
    const admin = await createUser({ role: "admin" });
    const vendor = await createUser({
      role: "vendor",
      plan: "premium",
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
    const pending = await createItem(vendor._id, { approvalStatus: "pending" });

    const approved = await approveMenuItem(pending._id, admin._id);
    expect(approved.approvalStatus).toBe("approved");
    expect(approved.isAvailable).toBe(true);
  });

  it("keeps the three most recently approved items when a Premium vendor downgrades", async () => {
    const vendor = await createUser({
      role: "vendor",
      plan: "premium",
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    const items = [];
    for (let index = 0; index < 5; index += 1) {
      items.push(
        await createItem(vendor._id, {
          approvedAt: new Date(Date.UTC(2026, 0, index + 1)),
        }),
      );
    }

    await UserModel.updateOne(
      { _id: vendor._id },
      { $set: { subscriptionPlan: "free", subscriptionExpiresAt: null } },
    );

    const deactivated = await enforceFreeLimitOnDowngrade(vendor._id);
    expect(deactivated).toBe(2);
    expect(await getActiveItemCount(vendor._id)).toBe(FREE_ACTIVE_ITEM_LIMIT);

    const remainActive = await MenuItemModel.find({
      vendorId: vendor._id,
      isAvailable: true,
    })
      .sort({ approvedAt: 1 })
      .lean();
    expect(remainActive.map((item) => item._id.toString())).toEqual(
      items.slice(-FREE_ACTIVE_ITEM_LIMIT).map((item) => item._id.toString()),
    );

    const deactivatedItems = await MenuItemModel.find({
      _id: { $in: items.slice(0, 2).map((item) => item._id) },
    }).lean();
    expect(deactivatedItems.every((item) => item.isAvailable === false)).toBe(true);
  });

  it("uses a deterministic tie-breaker when approval timestamps are equal", async () => {
    const vendor = await createUser({
      role: "vendor",
      plan: "premium",
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    const sameApprovedAt = new Date(Date.UTC(2026, 5, 1));
    const items = [];
    for (let index = 0; index < 5; index += 1) {
      items.push(await createItem(vendor._id, { approvedAt: sameApprovedAt }));
    }

    // Force identical createdAt values so the _id tie-breaker decides which
    // three items stay active.
    await MenuItemModel.collection.updateMany(
      { _id: { $in: items.map((item) => item._id) } },
      { $set: { createdAt: new Date(Date.UTC(2026, 4, 1)) } },
    );

    await UserModel.updateOne(
      { _id: vendor._id },
      { $set: { subscriptionPlan: "free", subscriptionExpiresAt: null } },
    );

    const deactivated = await enforceFreeLimitOnDowngrade(vendor._id);
    expect(deactivated).toBe(2);
    expect(await getActiveItemCount(vendor._id)).toBe(FREE_ACTIVE_ITEM_LIMIT);

    const expectedActiveIds = [...items]
      .sort((first, second) =>
        first._id.toString() < second._id.toString() ? 1 : -1,
      )
      .slice(0, FREE_ACTIVE_ITEM_LIMIT)
      .map((item) => item._id.toString())
      .sort();

    const remainActive = await MenuItemModel.find({
      vendorId: vendor._id,
      isAvailable: true,
    }).lean();

    expect(remainActive.map((item) => item._id.toString()).sort()).toEqual(
      expectedActiveIds,
    );
  });

  it("rejects approval from a non-admin account", async () => {
    const vendor = await createUser({ role: "vendor", plan: "free" });
    const pending = await createItem(vendor._id, { approvalStatus: "pending" });

    await expect(approveMenuItem(pending._id, vendor._id)).rejects.toMatchObject({
      status: 403,
    });
  });

  it("never treats blocked vendors or non-vendors as Premium", async () => {
    const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    expect(
      isPremiumVendor({
        role: "vendor",
        isBlocked: true,
        subscriptionPlan: "premium",
        subscriptionExpiresAt: future,
      }),
    ).toBe(false);
    expect(
      isPremiumVendor({
        role: "customer",
        isBlocked: false,
        subscriptionPlan: "premium",
        subscriptionExpiresAt: future,
      }),
    ).toBe(false);
    expect(
      isPremiumVendor({
        role: "admin",
        isBlocked: false,
        subscriptionPlan: "premium",
        subscriptionExpiresAt: future,
      }),
    ).toBe(false);

    const pollutedNonVendor = await UserModel.create({
      _id: new Types.ObjectId(),
      name: "Non Vendor",
      email: `nonvendor-${Date.now()}@example.com`,
      emailVerified: true,
      role: "customer",
      isBlocked: false,
      subscriptionPlan: "premium",
      subscriptionExpiresAt: future,
    });
    const synced = await syncExpiredVendorSubscription(pollutedNonVendor._id);
    expect(synced.downgraded).toBe(true);
    expect(synced.subscriptionPlan).toBe("free");
    expect(synced.subscriptionExpiresAt).toBeNull();
  });

  it("atomically downgrades expired Premium subscriptions and trims active items under concurrency", async () => {
    const now = new Date();
    const expiredVendor = await createUser({
      role: "vendor",
      plan: "premium",
      expiresAt: new Date(now.getTime()), // exactly <= now triggers expiry
    });
    await UserModel.updateOne(
      { _id: expiredVendor._id },
      { $set: { stripeSubscriptionId: "sub_expired_1" } },
    );

    const items = [];
    for (let index = 0; index < 5; index += 1) {
      items.push(
        await createItem(expiredVendor._id, {
          approvedAt: new Date(Date.UTC(2026, 1, index + 1)),
        }),
      );
    }

    // Active non-expired Premium vendor must remain untouched.
    const activePremiumVendor = await createUser({
      role: "vendor",
      plan: "premium",
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    });
    for (let index = 0; index < 4; index += 1) {
      await createItem(activePremiumVendor._id);
    }

    const activeSync = await syncExpiredVendorSubscription(activePremiumVendor._id, now);
    expect(activeSync.downgraded).toBe(false);
    expect(activeSync.subscriptionPlan).toBe("premium");
    expect(await getActiveItemCount(activePremiumVendor._id)).toBe(4);

    // Concurrent expiry syncs must succeed without write-conflict errors and downgrade once cleanly.
    const concurrentResults = await Promise.all(
      Array.from({ length: 6 }, () => syncExpiredVendorSubscription(expiredVendor._id, now)),
    );
    expect(concurrentResults.every((res) => res.subscriptionPlan === "free")).toBe(true);
    const totalDeactivated = concurrentResults.reduce((sum, res) => sum + res.deactivatedCount, 0);
    expect(totalDeactivated).toBe(2);

    const updatedVendor = await UserModel.findById(expiredVendor._id).lean();
    expect(updatedVendor?.subscriptionPlan).toBe("free");
    expect(updatedVendor?.subscriptionExpiresAt).toBeNull();
    expect(updatedVendor?.stripeSubscriptionId).toBeNull();
    expect(await getActiveItemCount(expiredVendor._id)).toBe(FREE_ACTIVE_ITEM_LIMIT);

    const remainingActive = await MenuItemModel.find({
      vendorId: expiredVendor._id,
      isAvailable: true,
    })
      .sort({ approvedAt: 1 })
      .lean();
    expect(remainingActive.map((item) => item._id.toString())).toEqual(
      items.slice(-FREE_ACTIVE_ITEM_LIMIT).map((item) => item._id.toString()),
    );
  });

  it("downgrades expired vendors during availability updates and admin approvals", async () => {
    const admin = await createUser({ role: "admin" });
    const expiredVendor = await createUser({
      role: "vendor",
      plan: "premium",
      expiresAt: new Date(Date.now() - 10_000),
    });

    const items = [];
    for (let index = 0; index < 4; index += 1) {
      items.push(
        await createItem(expiredVendor._id, {
          approvedAt: new Date(Date.UTC(2026, 2, index + 1)),
        }),
      );
    }
    const extraInactive = await createItem(expiredVendor._id, { isAvailable: false });
    const extraPending = await createItem(expiredVendor._id, {
      approvalStatus: "pending",
      isAvailable: true,
    });

    // Activating another item downgrades to Free + caps active items at 3 + rejects 4th.
    await expect(
      setMenuItemAvailability({
        itemId: extraInactive._id,
        vendorId: expiredVendor._id,
        isAvailable: true,
      }),
    ).rejects.toBeInstanceOf(VendorLimitError);
    expect(await getActiveItemCount(expiredVendor._id)).toBe(FREE_ACTIVE_ITEM_LIMIT);

    // Approving pending item keeps it inactive since vendor is now downgraded at cap (3).
    const approved = await approveMenuItem(extraPending._id, admin._id);
    expect(approved.approvalStatus).toBe("approved");
    expect(approved.isAvailable).toBe(false);

    // Admin override to activate 4th item on Free/downgraded vendor also throws VendorLimitError.
    await expect(
      setMenuItemStatusByAdmin({
        itemId: extraInactive._id,
        adminId: admin._id,
        status: "approved",
      }),
    ).rejects.toBeInstanceOf(VendorLimitError);
  });
});
