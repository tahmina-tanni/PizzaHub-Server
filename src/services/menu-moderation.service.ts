import mongoose, { isValidObjectId } from "mongoose";
import { z } from "zod";
import {
  MENU_CATEGORY_VALUES,
  MENU_SORTS,
  type SubscriptionPlan,
} from "../config/constants.js";
import { AppError } from "../lib/errors.js";
import { MenuItemModel } from "../models/menu-item.model.js";
import { OrderModel } from "../models/order.model.js";
import { UserModel } from "../models/user.model.js";
import {
  approveMenuItem,
  isPremiumVendor,
  isSubscriptionExpired,
  setMenuItemStatusByAdmin,
  syncExpiredVendorSubscription,
  syncExpiredVendorSubscriptions,
} from "./vendor-limit.service.js";
import {
  serializeVendorMenuItem,
  vendorMenuStatusFilterSchema,
  type VendorMenuCounts,
  type VendorMenuItemSource,
  type VendorMenuItemView,
  type VendorMenuStatusFilter,
} from "./vendor-menu.service.js";

export const rejectMenuItemSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(3, "Provide a rejection reason of at least 3 characters.")
    .max(500, "The rejection reason must be at most 500 characters."),
});

export const adminMenuStatusSchema = z
  .object({
    status: z.enum(["approved", "inactive", "rejected", "pending"]),
    reason: z
      .string()
      .trim()
      .min(3, "Provide a rejection reason of at least 3 characters.")
      .max(500, "The rejection reason must be at most 500 characters.")
      .optional(),
  })
  .superRefine((value, context) => {
    if (value.status === "rejected" && !value.reason) {
      context.addIssue({
        code: "custom",
        path: ["reason"],
        message: "Provide a rejection reason when rejecting a menu item.",
      });
    }
  });

export const adminMenuListQuerySchema = z.object({
  status: vendorMenuStatusFilterSchema.default("all"),
  category: z.enum(MENU_CATEGORY_VALUES).optional(),
  search: z.string().trim().max(120).optional(),
  sort: z.enum(MENU_SORTS).default("newest"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

export type RejectMenuItemInput = z.infer<typeof rejectMenuItemSchema>;
export type AdminMenuStatusInput = z.infer<typeof adminMenuStatusSchema>;
export type AdminMenuListQuery = z.infer<typeof adminMenuListQuerySchema>;

export interface AdminMenuVendorInfo {
  id: string;
  name: string;
  email: string;
  location: string | null;
  isBlocked: boolean;
  subscriptionPlan: SubscriptionPlan;
}

export interface AdminMenuItemView extends VendorMenuItemView {
  vendor: AdminMenuVendorInfo | null;
}

export interface AdminMenuListResult {
  items: AdminMenuItemView[];
  counts: VendorMenuCounts;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrevious: boolean;
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sortSpec(sort: AdminMenuListQuery["sort"]): Record<string, 1 | -1> {
  if (sort === "price_asc") return { price: 1, _id: 1 };
  if (sort === "price_desc") return { price: -1, _id: 1 };
  return { createdAt: -1, _id: -1 };
}

function statusClause(status: Exclude<VendorMenuStatusFilter, "all">) {
  if (status === "pending" || status === "rejected") return { approvalStatus: status };
  if (status === "approved") return { approvalStatus: "approved", isAvailable: true };
  return { approvalStatus: "approved", isAvailable: false };
}

function assertItemId(itemId: string): void {
  if (!isValidObjectId(itemId)) {
    throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
  }
}

async function loadVendorInfo(vendorId: unknown): Promise<AdminMenuVendorInfo | null> {
  const vendor = await UserModel.findById(vendorId)
    .select("_id role name businessName email location isBlocked subscriptionPlan subscriptionExpiresAt")
    .lean();
  if (!vendor) return null;

  const now = new Date();
  let effectivePlan = vendor.subscriptionPlan ?? "free";
  let effectiveExpiresAt = vendor.subscriptionExpiresAt ?? null;
  if (
    isSubscriptionExpired(
      {
        role: vendor.role,
        subscriptionPlan: effectivePlan,
        subscriptionExpiresAt: effectiveExpiresAt,
      },
      now,
    )
  ) {
    const synced = await syncExpiredVendorSubscription(String(vendor._id), now);
    effectivePlan = synced.subscriptionPlan;
    effectiveExpiresAt = synced.subscriptionExpiresAt;
  }

  const isEffectivePremium = isPremiumVendor(
    {
      role: vendor.role,
      isBlocked: Boolean(vendor.isBlocked),
      subscriptionPlan: effectivePlan,
      subscriptionExpiresAt: effectiveExpiresAt,
    },
    now,
  );

  return {
    id: String(vendor._id),
    name: vendor.businessName ?? vendor.name,
    email: vendor.email,
    location: vendor.location ?? null,
    isBlocked: Boolean(vendor.isBlocked),
    subscriptionPlan: isEffectivePremium ? "premium" : "free",
  };
}

export async function listAdminMenuItems(
  query: AdminMenuListQuery,
): Promise<AdminMenuListResult> {
  const filter: Record<string, unknown> = {};
  if (query.status !== "all") Object.assign(filter, statusClause(query.status));
  if (query.category) filter.category = query.category;
  if (query.search) {
    filter.name = { $regex: escapeRegex(query.search), $options: "i" };
  }

  const initialItems = await MenuItemModel.find(filter)
    .select("vendorId")
    .sort(sortSpec(query.sort))
    .skip((query.page - 1) * query.limit)
    .limit(query.limit)
    .lean();

  const initialVendorIds = [...new Set(initialItems.map((item) => String(item.vendorId)))];
  if (initialVendorIds.length > 0) {
    const now = new Date();
    const candidateVendors = await UserModel.find({
      _id: { $in: initialVendorIds },
      subscriptionPlan: "premium",
      subscriptionExpiresAt: { $ne: null, $lte: now },
    })
      .select("_id role subscriptionPlan subscriptionExpiresAt")
      .lean();
    const expiredIds = candidateVendors
      .filter((vendor) =>
        isSubscriptionExpired(
          {
            role: vendor.role,
            subscriptionPlan: vendor.subscriptionPlan ?? "free",
            subscriptionExpiresAt: vendor.subscriptionExpiresAt ?? null,
          },
          now,
        ),
      )
      .map((vendor) => String(vendor._id));
    if (expiredIds.length > 0) {
      await syncExpiredVendorSubscriptions(expiredIds, now);
    }
  }

  const [total, items, all, pending, approved, inactive, rejected] = await Promise.all([
    MenuItemModel.countDocuments(filter),
    MenuItemModel.find(filter)
      .sort(sortSpec(query.sort))
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    MenuItemModel.countDocuments({}),
    MenuItemModel.countDocuments({ approvalStatus: "pending" }),
    MenuItemModel.countDocuments({ approvalStatus: "approved", isAvailable: true }),
    MenuItemModel.countDocuments({ approvalStatus: "approved", isAvailable: false }),
    MenuItemModel.countDocuments({ approvalStatus: "rejected" }),
  ]);

  const vendorIds = [...new Set(items.map((item) => String(item.vendorId)))];
  const vendors =
    vendorIds.length > 0
      ? await UserModel.find({ _id: { $in: vendorIds } })
          .select("_id role name businessName email location isBlocked subscriptionPlan subscriptionExpiresAt")
          .lean()
      : [];
  const vendorById = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));

  const totalPages = total === 0 ? 0 : Math.ceil(total / query.limit);
  const now = new Date();

  return {
    items: (items as Array<VendorMenuItemSource & { vendorId: unknown }>).map((item) => {
      const vendor = vendorById.get(String(item.vendorId));
      const base = serializeVendorMenuItem(item, vendor?.location ?? null);
      const isEffectivePremium = vendor
        ? isPremiumVendor(
            {
              role: vendor.role,
              isBlocked: Boolean(vendor.isBlocked),
              subscriptionPlan: vendor.subscriptionPlan ?? "free",
              subscriptionExpiresAt: vendor.subscriptionExpiresAt ?? null,
            },
            now,
          )
        : false;
      return {
        ...base,
        vendor: vendor
          ? {
              id: String(vendor._id),
              name: vendor.businessName ?? vendor.name,
              email: vendor.email,
              location: vendor.location ?? null,
              isBlocked: Boolean(vendor.isBlocked),
              subscriptionPlan: isEffectivePremium ? "premium" : "free",
            }
          : null,
      };
    }),
    counts: { all, pending, approved, inactive, rejected },
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages,
      hasNext: query.page < totalPages,
      hasPrevious: query.page > 1,
    },
  };
}

export async function approveMenuItemForAdmin(
  itemId: string,
  adminId: string,
): Promise<AdminMenuItemView> {
  assertItemId(itemId);

  const item = await approveMenuItem(itemId, adminId);
  const vendor = await loadVendorInfo(item.vendorId);
  return {
    ...serializeVendorMenuItem(item as unknown as VendorMenuItemSource, vendor?.location ?? null),
    vendor,
  };
}

/**
 * Rejection is limited to pending items. Rejected items are also forced
 * inactive so they can never leak into the public menu.
 */
export async function rejectMenuItemForAdmin(
  itemId: string,
  adminId: string,
  input: RejectMenuItemInput,
): Promise<AdminMenuItemView> {
  assertItemId(itemId);

  const admin = await UserModel.findOne({ _id: adminId, role: "admin" })
    .select("_id")
    .lean();
  if (!admin) {
    throw new AppError(403, "FORBIDDEN", "Only an admin can reject menu items.");
  }

  const item = await MenuItemModel.findOne({ _id: itemId });
  if (!item) {
    throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
  }
  if (item.approvalStatus !== "pending") {
    throw new AppError(
      409,
      "ITEM_NOT_PENDING",
      "Only pending menu items can be rejected.",
    );
  }

  item.approvalStatus = "rejected";
  item.rejectionReason = input.reason;
  item.approvedAt = null;
  item.isAvailable = false;

  const saved = await item.save();
  const vendor = await loadVendorInfo(saved.vendorId);
  return {
    ...serializeVendorMenuItem(saved, vendor?.location ?? null),
    vendor,
  };
}

export async function updateMenuItemStatusForAdmin(
  itemId: string,
  adminId: string,
  input: AdminMenuStatusInput,
): Promise<AdminMenuItemView> {
  assertItemId(itemId);

  const item = await setMenuItemStatusByAdmin({
    itemId,
    adminId,
    status: input.status,
    reason: input.reason,
  });
  const vendor = await loadVendorInfo(item.vendorId);
  return {
    ...serializeVendorMenuItem(item as unknown as VendorMenuItemSource, vendor?.location ?? null),
    vendor,
  };
}

/**
 * Admin deletion preserves order history using the same shared MongoDB
 * transaction write-lock on the item document as `createOrder`.
 */
export async function deleteMenuItemForAdmin(
  itemId: string,
  adminId: string,
): Promise<void> {
  assertItemId(itemId);

  const admin = await UserModel.findOne({ _id: adminId, role: "admin" })
    .select("_id")
    .lean();
  if (!admin) {
    throw new AppError(403, "FORBIDDEN", "Only an admin can delete menu items.");
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const item = await MenuItemModel.findOneAndUpdate(
        { _id: itemId },
        { $currentDate: { updatedAt: true } },
        { session, timestamps: false, returnDocument: "after" },
      ).lean();

      if (!item) {
        throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
      }

      const referenced = await OrderModel.findOne({ itemId: item._id })
        .session(session)
        .select("_id")
        .lean();

      if (referenced) {
        throw new AppError(
          409,
          "ITEM_HAS_ORDER_HISTORY",
          "This item has order history and cannot be deleted. Mark it inactive or rejected instead.",
        );
      }

      await MenuItemModel.deleteOne({ _id: item._id }, { session });
    });
  } finally {
    await session.endSession();
  }
}
