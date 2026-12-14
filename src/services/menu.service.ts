import { isValidObjectId } from "mongoose";
import { z } from "zod";
import {
  MENU_CATEGORY_VALUES,
  MENU_SORTS,
  type MenuCategory,
} from "../config/constants.js";
import { AppError } from "../lib/errors.js";
import { MenuItemModel } from "../models/menu-item.model.js";
import { UserModel } from "../models/user.model.js";
import {
  isPremiumVendor,
  isSubscriptionExpired,
  syncExpiredVendorSubscription,
  syncExpiredVendorSubscriptions,
} from "./vendor-limit.service.js";

const objectIdString = z
  .string()
  .trim()
  .refine((value) => isValidObjectId(value), "A valid menu item id is required.");

export const menuListQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  category: z.enum(MENU_CATEGORY_VALUES).optional(),
  location: z.string().trim().max(120).optional(),
  sort: z.enum(MENU_SORTS).default("newest"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(48).default(12),
});

export type MenuListQuery = z.infer<typeof menuListQuerySchema>;

export interface MenuVendorSummary {
  id: string;
  name: string;
  location: string | null;
  isPremium: boolean;
}

export interface PublicMenuItem {
  id: string;
  name: string;
  description: string;
  price: number;
  category: MenuCategory;
  location: string | null;
  imageUrl: string;
  createdAt: string;
  vendor: MenuVendorSummary;
}

export interface MenuListResult {
  items: PublicMenuItem[];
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

function sortSpec(sort: MenuListQuery["sort"]): Record<string, 1 | -1> {
  if (sort === "price_asc") return { price: 1, _id: 1 };
  if (sort === "price_desc") return { price: -1, _id: 1 };
  return { createdAt: -1, _id: -1 };
}

/**
 * Public menu listing. Only approved + available items from non-blocked vendors
 * are ever returned, regardless of what the caller asks for.
 */
export async function listPublicMenu(query: MenuListQuery): Promise<MenuListResult> {
  const vendors = await UserModel.find({
    role: "vendor",
    isBlocked: { $ne: true },
  })
    .select("_id name businessName location isBlocked subscriptionPlan subscriptionExpiresAt")
    .lean();

  const vendorIds = vendors.map((vendor) => vendor._id);
  if (vendorIds.length === 0) {
    return {
      items: [],
      pagination: {
        page: query.page,
        limit: query.limit,
        total: 0,
        totalPages: 0,
        hasNext: false,
        hasPrevious: query.page > 1,
      },
    };
  }

  const now = new Date();
  const expiredVendorIds = vendors
    .filter((vendor) =>
      isSubscriptionExpired(
        {
          role: "vendor",
          subscriptionPlan: vendor.subscriptionPlan ?? "free",
          subscriptionExpiresAt: vendor.subscriptionExpiresAt ?? null,
        },
        now,
      ),
    )
    .map((vendor) => vendor._id);

  const syncedByVendorId =
    expiredVendorIds.length > 0
      ? await syncExpiredVendorSubscriptions(expiredVendorIds, now)
      : null;

  const normalizedVendors = vendors.map((vendor) => {
    const synced = syncedByVendorId?.get(String(vendor._id));
    if (!synced) return vendor;
    return {
      ...vendor,
      subscriptionPlan: synced.subscriptionPlan,
      subscriptionExpiresAt: synced.subscriptionExpiresAt,
    };
  });

  const itemFilter: Record<string, unknown> = {
    vendorId: { $in: vendorIds },
    approvalStatus: "approved",
    isAvailable: true,
  };
  if (query.category) itemFilter.category = query.category;
  if (query.search) {
    itemFilter.name = { $regex: escapeRegex(query.search), $options: "i" };
  }
  if (query.location) {
    const locationRegex = new RegExp(escapeRegex(query.location), "i");
    const matchingVendorIds = normalizedVendors
      .filter((vendor) => typeof vendor.location === "string" && locationRegex.test(vendor.location))
      .map((vendor) => vendor._id);

    itemFilter.$or = [
      { location: locationRegex },
      ...(matchingVendorIds.length > 0
        ? [{ location: { $in: [null, ""] }, vendorId: { $in: matchingVendorIds } }]
        : []),
    ];
  }

  const [total, items] = await Promise.all([
    MenuItemModel.countDocuments(itemFilter),
    MenuItemModel.find(itemFilter)
      .sort(sortSpec(query.sort))
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
  ]);

  const vendorById = new Map(normalizedVendors.map((vendor) => [String(vendor._id), vendor]));
  const totalPages = total === 0 ? 0 : Math.ceil(total / query.limit);

  return {
    items: items.flatMap((item) => {
      const vendor = vendorById.get(String(item.vendorId));
      if (!vendor) return [];
      const effectiveLocation = item.location?.trim() ? item.location : (vendor.location ?? null);
      const isPremium = isPremiumVendor(
        {
          role: "vendor",
          isBlocked: Boolean(vendor.isBlocked),
          subscriptionPlan: vendor.subscriptionPlan ?? "free",
          subscriptionExpiresAt: vendor.subscriptionExpiresAt ?? null,
        },
        now,
      );
      return [
        {
          id: String(item._id),
          name: item.name,
          description: item.description,
          price: item.price,
          category: item.category,
          location: effectiveLocation,
          imageUrl: item.imageUrl,
          createdAt: item.createdAt.toISOString(),
          vendor: {
            id: String(vendor._id),
            name: vendor.businessName ?? vendor.name,
            location: vendor.location ?? null,
            isPremium,
          },
        },
      ];
    }),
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

export async function getPublicMenuItem(itemId: string): Promise<PublicMenuItem> {
  if (!isValidObjectId(itemId)) {
    throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
  }

  const item = await MenuItemModel.findOne({
    _id: itemId,
    approvalStatus: "approved",
    isAvailable: true,
  }).lean();

  if (!item) {
    throw new AppError(404, "ITEM_NOT_FOUND", "The menu item is not available.");
  }

  const vendor = await UserModel.findOne({
    _id: item.vendorId,
    role: "vendor",
    isBlocked: { $ne: true },
  })
    .select("_id name businessName location isBlocked subscriptionPlan subscriptionExpiresAt")
    .lean();

  if (!vendor) {
    throw new AppError(404, "ITEM_NOT_FOUND", "The menu item is not available.");
  }

  const now = new Date();
  let effectivePlan = vendor.subscriptionPlan ?? "free";
  let effectiveExpiresAt = vendor.subscriptionExpiresAt ?? null;
  if (
    isSubscriptionExpired(
      {
        role: "vendor",
        subscriptionPlan: effectivePlan,
        subscriptionExpiresAt: effectiveExpiresAt,
      },
      now,
    )
  ) {
    const synced = await syncExpiredVendorSubscription(vendor._id, now);
    effectivePlan = synced.subscriptionPlan;
    effectiveExpiresAt = synced.subscriptionExpiresAt;
    if (synced.deactivatedCount > 0) {
      const stillAvailable = await MenuItemModel.exists({
        _id: item._id,
        approvalStatus: "approved",
        isAvailable: true,
      });
      if (!stillAvailable) {
        throw new AppError(404, "ITEM_NOT_FOUND", "The menu item is not available.");
      }
    }
  }

  const isPremium = isPremiumVendor(
    {
      role: "vendor",
      isBlocked: Boolean(vendor.isBlocked),
      subscriptionPlan: effectivePlan,
      subscriptionExpiresAt: effectiveExpiresAt,
    },
    now,
  );

  const effectiveLocation = item.location?.trim() ? item.location : (vendor.location ?? null);

  return {
    id: String(item._id),
    name: item.name,
    description: item.description,
    price: item.price,
    category: item.category,
    location: effectiveLocation,
    imageUrl: item.imageUrl,
    createdAt: item.createdAt.toISOString(),
    vendor: {
      id: String(vendor._id),
      name: vendor.businessName ?? vendor.name,
      location: vendor.location ?? null,
      isPremium,
    },
  };
}

export { objectIdString };
