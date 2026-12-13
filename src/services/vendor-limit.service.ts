import mongoose, { type ClientSession, type Types } from "mongoose";
import { FREE_ACTIVE_ITEM_LIMIT, type UserRole } from "../config/constants.js";
import { AppError, VendorLimitError } from "../lib/errors.js";
import { MenuItemModel, type MenuItemDocument } from "../models/menu-item.model.js";
import { UserModel, type User } from "../models/user.model.js";

type ObjectIdLike = string | Types.ObjectId;

interface VendorPlanFields {
  role: UserRole;
  isBlocked: boolean;
  subscriptionPlan: User["subscriptionPlan"];
  subscriptionExpiresAt: Date | null;
}

export function isPremiumVendor(vendor: VendorPlanFields, now = new Date()): boolean {
  if (vendor.role !== "vendor" || vendor.subscriptionPlan !== "premium") return false;
  if (!vendor.subscriptionExpiresAt) return true;
  return vendor.subscriptionExpiresAt.getTime() > now.getTime();
}

/**
 * Serialize all limit-sensitive writes for one vendor by writing to the
 * vendor document inside the transaction. Concurrent transactions touching
 * the same vendor document get a write conflict and the driver retries them,
 * which makes the following count see the other transaction's commit.
 */
async function lockVendor(vendorId: ObjectIdLike, session: ClientSession): Promise<void> {
  const result = await UserModel.updateOne(
    { _id: vendorId },
    { $currentDate: { updatedAt: true } },
    { session },
  );
  if (result.matchedCount === 0) {
    throw new AppError(404, "VENDOR_NOT_FOUND", "The vendor account was not found.");
  }
}

async function countActiveItems(
  vendorId: ObjectIdLike,
  session: ClientSession,
): Promise<number> {
  return MenuItemModel.countDocuments(
    {
      vendorId,
      approvalStatus: "approved",
      isAvailable: true,
    },
    { session },
  );
}

async function loadVendorForUpdate(
  vendorId: ObjectIdLike,
  session: ClientSession,
): Promise<VendorPlanFields> {
  const vendor = await UserModel.findById(vendorId).session(session).lean();
  if (!vendor) {
    throw new AppError(404, "VENDOR_NOT_FOUND", "The vendor account was not found.");
  }
  if (vendor.isBlocked) {
    throw new AppError(403, "VENDOR_BLOCKED", "This vendor account is blocked.");
  }
  return {
    role: vendor.role,
    isBlocked: vendor.isBlocked,
    subscriptionPlan: vendor.subscriptionPlan,
    subscriptionExpiresAt: vendor.subscriptionExpiresAt ?? null,
  };
}

export async function getActiveItemCount(vendorId: ObjectIdLike): Promise<number> {
  return MenuItemModel.countDocuments({
    vendorId,
    approvalStatus: "approved",
    isAvailable: true,
  });
}

/**
 * Admin approval is always allowed. For Free vendors, a fourth approved item
 * is stored as approved + inactive instead of rejecting the approval.
 */
export async function approveMenuItem(
  itemId: ObjectIdLike,
  adminId: ObjectIdLike,
): Promise<MenuItemDocument> {
  const session = await mongoose.startSession();
  let result: MenuItemDocument | null = null;

  try {
    await session.withTransaction(async () => {
      const item = await MenuItemModel.findById(itemId).session(session);
      if (!item) {
        throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
      }

      const admin = await UserModel.findById(adminId).session(session).lean();
      if (!admin || admin.role !== "admin") {
        throw new AppError(403, "FORBIDDEN", "Only an admin can approve menu items.");
      }

      if (item.approvalStatus === "approved") {
        result = item;
        return;
      }

      const vendor = await loadVendorForUpdate(item.vendorId, session);
      await lockVendor(item.vendorId, session);

      const activeCount = await countActiveItems(item.vendorId, session);
      const premium = isPremiumVendor(vendor);
      const mustRemainInactive =
        !premium && activeCount >= FREE_ACTIVE_ITEM_LIMIT;

      item.approvalStatus = "approved";
      item.approvedAt = new Date();
      item.rejectionReason = null;
      if (mustRemainInactive) {
        item.isAvailable = false;
      }

      result = await item.save({ session });
    });
  } finally {
    await session.endSession();
  }

  if (!result) {
    throw new AppError(500, "APPROVAL_FAILED", "The menu item could not be approved.");
  }
  return result;
}

/**
 * Activate/deactivate an approved item. Free vendors can only activate while
 * fewer than three items are active; the check and write share one transaction.
 */
export async function setMenuItemAvailability(options: {
  itemId: ObjectIdLike;
  vendorId: ObjectIdLike;
  isAvailable: boolean;
}): Promise<MenuItemDocument> {
  const { itemId, vendorId, isAvailable } = options;
  const session = await mongoose.startSession();
  let result: MenuItemDocument | null = null;

  try {
    await session.withTransaction(async () => {
      const item = await MenuItemModel.findOne({ _id: itemId, vendorId }).session(session);
      if (!item) {
        throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
      }
      if (item.approvalStatus !== "approved") {
        throw new AppError(
          409,
          "ITEM_NOT_APPROVED",
          "Only approved menu items can be activated or deactivated.",
        );
      }

      if (isAvailable && !item.isAvailable) {
        const vendor = await loadVendorForUpdate(vendorId, session);
        if (!isPremiumVendor(vendor)) {
          await lockVendor(vendorId, session);
          const activeCount = await countActiveItems(vendorId, session);
          if (activeCount >= FREE_ACTIVE_ITEM_LIMIT) {
            throw new VendorLimitError();
          }
        }
      }

      item.isAvailable = isAvailable;
      result = await item.save({ session });
    });
  } finally {
    await session.endSession();
  }

  if (!result) {
    throw new AppError(500, "AVAILABILITY_UPDATE_FAILED", "The item could not be updated.");
  }
  return result;
}

export async function setMenuItemStatusByAdmin(options: {
  itemId: ObjectIdLike;
  adminId: ObjectIdLike;
  status: "approved" | "inactive" | "rejected" | "pending";
  reason?: string;
}): Promise<MenuItemDocument> {
  const { itemId, adminId, status, reason } = options;
  const session = await mongoose.startSession();
  let result: MenuItemDocument | null = null;

  try {
    await session.withTransaction(async () => {
      const admin = await UserModel.findById(adminId).session(session).lean();
      if (!admin || admin.role !== "admin") {
        throw new AppError(403, "FORBIDDEN", "Only an admin can moderate menu items.");
      }

      const item = await MenuItemModel.findById(itemId).session(session);
      if (!item) {
        throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
      }

      if (status === "approved") {
        const wasActive = item.approvalStatus === "approved" && item.isAvailable;
        if (!wasActive) {
          const vendor = await loadVendorForUpdate(item.vendorId, session);
          if (!isPremiumVendor(vendor)) {
            await lockVendor(item.vendorId, session);
            const activeCount = await countActiveItems(item.vendorId, session);
            if (activeCount >= FREE_ACTIVE_ITEM_LIMIT) {
              throw new VendorLimitError();
            }
          }
        }
        item.approvalStatus = "approved";
        item.isAvailable = true;
        item.approvedAt = item.approvedAt ?? new Date();
        item.rejectionReason = null;
      } else if (status === "inactive") {
        item.approvalStatus = "approved";
        item.isAvailable = false;
        item.approvedAt = item.approvedAt ?? new Date();
        item.rejectionReason = null;
      } else if (status === "rejected") {
        item.approvalStatus = "rejected";
        item.isAvailable = false;
        item.approvedAt = null;
        item.rejectionReason = reason ?? "Removed by administrator.";
      } else {
        item.approvalStatus = "pending";
        item.approvedAt = null;
        item.rejectionReason = null;
      }

      result = await item.save({ session });
    });
  } finally {
    await session.endSession();
  }

  if (!result) {
    throw new AppError(500, "MODERATION_FAILED", "The menu item status could not be updated.");
  }
  return result;
}

/**
 * On a Premium -> Free downgrade, keep the three most recently approved active
 * items and mark any older active items inactive. Ties on `approvedAt` fall
 * back to descending `createdAt` and then descending `_id` so the result is
 * deterministic even for items approved in the same millisecond.
 */
export async function enforceFreeLimitOnDowngrade(vendorId: ObjectIdLike): Promise<number> {
  const session = await mongoose.startSession();
  let deactivated = 0;

  try {
    await session.withTransaction(async () => {
      const vendor = await loadVendorForUpdate(vendorId, session);
      if (isPremiumVendor(vendor)) {
        deactivated = 0;
        return;
      }

      await lockVendor(vendorId, session);
      const activeItems = await MenuItemModel.find({
        vendorId,
        approvalStatus: "approved",
        isAvailable: true,
      })
        .sort({ approvedAt: -1, createdAt: -1, _id: -1 })
        .session(session);

      if (activeItems.length <= FREE_ACTIVE_ITEM_LIMIT) {
        deactivated = 0;
        return;
      }

      const excessIds = activeItems
        .slice(FREE_ACTIVE_ITEM_LIMIT)
        .map((item) => item._id);

      const updateResult = await MenuItemModel.updateMany(
        { _id: { $in: excessIds } },
        { $set: { isAvailable: false } },
        { session },
      );
      deactivated = updateResult.modifiedCount;
    });
  } finally {
    await session.endSession();
  }

  return deactivated;
}
