import mongoose, { isValidObjectId, Types } from "mongoose";
import { z } from "zod";
import {
  MENU_CATEGORY_VALUES,
  MENU_SORTS,
  deriveMenuStatus,
  type MenuApprovalStatus,
  type MenuCategory,
  type MenuStatus,
} from "../config/constants.js";
import { AppError } from "../lib/errors.js";
import { MenuItemModel, type MenuItemDocument } from "../models/menu-item.model.js";
import { OrderModel } from "../models/order.model.js";
import { UserModel } from "../models/user.model.js";
import { imgbbImageUrlSchema } from "./media.service.js";
import {
  setMenuItemAvailability,
  syncExpiredVendorSubscription,
} from "./vendor-limit.service.js";

const objectIdSchema = z
  .string()
  .trim()
  .refine((value) => isValidObjectId(value), "A valid menu item id is required.");

const itemContentShape = {
  name: z
    .string()
    .trim()
    .min(2, "Item name must be at least 2 characters.")
    .max(120, "Item name must be at most 120 characters."),
  description: z
    .string()
    .trim()
    .min(10, "Description must be at least 10 characters.")
    .max(2000, "Description must be at most 2000 characters."),
  price: z.coerce
    .number()
    .min(1, "Price must be at least 1.")
    .max(1_000_000, "Price is too large."),
  category: z.enum(MENU_CATEGORY_VALUES),
  location: z
    .string()
    .trim()
    .min(2, "Location must be at least 2 characters.")
    .max(120, "Location must be at most 120 characters."),
  imageUrl: imgbbImageUrlSchema,
};

export const createVendorMenuItemSchema = z.object(itemContentShape);

export const updateVendorMenuItemSchema = z
  .object({
    name: itemContentShape.name.optional(),
    description: itemContentShape.description.optional(),
    price: itemContentShape.price.optional(),
    category: itemContentShape.category.optional(),
    location: itemContentShape.location.optional(),
    imageUrl: itemContentShape.imageUrl.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one menu item field to update.",
  });

export const vendorAvailabilitySchema = z.object({
  isAvailable: z.boolean(),
});

export const vendorMenuStatusFilterSchema = z.enum([
  "all",
  "pending",
  "approved",
  "inactive",
  "rejected",
]);

export type VendorMenuStatusFilter = z.infer<typeof vendorMenuStatusFilterSchema>;

export const vendorMenuListQuerySchema = z.object({
  status: vendorMenuStatusFilterSchema.default("all"),
  search: z.string().trim().max(120).optional(),
  sort: z.enum(MENU_SORTS).default("newest"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(48).default(12),
});

export type VendorMenuListQuery = z.infer<typeof vendorMenuListQuerySchema>;
export type CreateVendorMenuItemInput = z.infer<typeof createVendorMenuItemSchema>;
export type UpdateVendorMenuItemInput = z.infer<typeof updateVendorMenuItemSchema>;

export interface VendorMenuItemView {
  id: string;
  name: string;
  description: string;
  price: number;
  category: MenuCategory;
  location: string | null;
  imageUrl: string;
  approvalStatus: MenuApprovalStatus;
  isAvailable: boolean;
  status: MenuStatus;
  rejectionReason: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface VendorMenuCounts {
  all: number;
  pending: number;
  approved: number;
  inactive: number;
  rejected: number;
}

export interface VendorMenuItemListResult {
  items: VendorMenuItemView[];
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

export interface VendorMenuItemSource {
  _id: Types.ObjectId;
  name: string;
  description: string;
  price: number;
  category: MenuCategory;
  location?: string | null;
  imageUrl: string;
  approvalStatus: MenuApprovalStatus;
  isAvailable: boolean;
  rejectionReason?: string | null;
  approvedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sortSpec(sort: VendorMenuListQuery["sort"]): Record<string, 1 | -1> {
  if (sort === "price_asc") return { price: 1, _id: 1 };
  if (sort === "price_desc") return { price: -1, _id: 1 };
  return { createdAt: -1, _id: -1 };
}

function statusClause(status: Exclude<VendorMenuStatusFilter, "all">) {
  if (status === "pending" || status === "rejected") return { approvalStatus: status };
  if (status === "approved") return { approvalStatus: "approved", isAvailable: true };
  return { approvalStatus: "approved", isAvailable: false };
}

export function serializeVendorMenuItem(
  item: VendorMenuItemSource,
  fallbackLocation: string | null = null,
): VendorMenuItemView {
  return {
    id: String(item._id),
    name: item.name,
    description: item.description,
    price: item.price,
    category: item.category,
    location: item.location?.trim() ? item.location : fallbackLocation,
    imageUrl: item.imageUrl,
    approvalStatus: item.approvalStatus,
    isAvailable: item.isAvailable,
    status: deriveMenuStatus({
      approvalStatus: item.approvalStatus,
      isAvailable: item.isAvailable,
    }),
    rejectionReason: item.rejectionReason ?? null,
    approvedAt: item.approvedAt ? item.approvedAt.toISOString() : null,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}

async function loadVendorLocation(vendorId: string | Types.ObjectId): Promise<string | null> {
  const vendor = await UserModel.findOne({ _id: vendorId, role: "vendor" })
    .select("location businessName")
    .lean();
  if (!vendor) {
    throw new AppError(404, "VENDOR_NOT_FOUND", "The vendor account was not found.");
  }
  return vendor.location ?? null;
}

function assertItemId(itemId: string): void {
  if (!isValidObjectId(itemId)) {
    throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
  }
}

export async function listVendorMenu(
  vendorId: string,
  query: VendorMenuListQuery,
): Promise<VendorMenuItemListResult> {
  await syncExpiredVendorSubscription(vendorId);
  const fallbackLocation = await loadVendorLocation(vendorId);
  const vendorObjectId = new Types.ObjectId(vendorId);

  const filter: Record<string, unknown> = { vendorId: vendorObjectId };
  if (query.status !== "all") Object.assign(filter, statusClause(query.status));
  if (query.search) {
    filter.name = { $regex: escapeRegex(query.search), $options: "i" };
  }

  const [total, items, all, pending, approved, inactive, rejected] = await Promise.all([
    MenuItemModel.countDocuments(filter),
    MenuItemModel.find(filter)
      .sort(sortSpec(query.sort))
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    MenuItemModel.countDocuments({ vendorId: vendorObjectId }),
    MenuItemModel.countDocuments({ vendorId: vendorObjectId, approvalStatus: "pending" }),
    MenuItemModel.countDocuments({
      vendorId: vendorObjectId,
      approvalStatus: "approved",
      isAvailable: true,
    }),
    MenuItemModel.countDocuments({
      vendorId: vendorObjectId,
      approvalStatus: "approved",
      isAvailable: false,
    }),
    MenuItemModel.countDocuments({ vendorId: vendorObjectId, approvalStatus: "rejected" }),
  ]);

  const totalPages = total === 0 ? 0 : Math.ceil(total / query.limit);

  return {
    items: (items as VendorMenuItemSource[]).map((item) =>
      serializeVendorMenuItem(item, fallbackLocation),
    ),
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

export async function getVendorMenuItem(
  vendorId: string,
  itemId: string,
): Promise<VendorMenuItemView> {
  assertItemId(itemId);
  await syncExpiredVendorSubscription(vendorId);

  const [fallbackLocation, item] = await Promise.all([
    loadVendorLocation(vendorId),
    MenuItemModel.findOne({ _id: itemId, vendorId }).lean(),
  ]);

  if (!item) {
    throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
  }

  return serializeVendorMenuItem(item as VendorMenuItemSource, fallbackLocation);
}

export async function createVendorMenuItem(
  vendorId: string,
  input: CreateVendorMenuItemInput,
): Promise<VendorMenuItemView> {
  const fallbackLocation = await loadVendorLocation(vendorId);

  const item = await MenuItemModel.create({
    vendorId: new Types.ObjectId(vendorId),
    name: input.name,
    description: input.description,
    price: input.price,
    category: input.category,
    location: input.location,
    imageUrl: input.imageUrl,
    approvalStatus: "pending",
    isAvailable: true,
    rejectionReason: null,
    approvedAt: null,
  });

  return serializeVendorMenuItem(item, fallbackLocation);
}

/**
 * Any content edit sends the item back to admin review. Availability is left
 * untouched, but a pending item is never publicly visible.
 */
export async function updateVendorMenuItem(
  vendorId: string,
  itemId: string,
  input: UpdateVendorMenuItemInput,
): Promise<VendorMenuItemView> {
  assertItemId(itemId);

  const [fallbackLocation, item] = await Promise.all([
    loadVendorLocation(vendorId),
    MenuItemModel.findOne({ _id: itemId, vendorId }),
  ]);

  if (!item) {
    throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
  }

  if (input.name !== undefined) item.name = input.name;
  if (input.description !== undefined) item.description = input.description;
  if (input.price !== undefined) item.price = input.price;
  if (input.category !== undefined) item.category = input.category;
  if (input.location !== undefined) item.location = input.location;
  if (input.imageUrl !== undefined) item.imageUrl = input.imageUrl;

  item.approvalStatus = "pending";
  item.approvedAt = null;
  item.rejectionReason = null;

  const saved = await item.save();
  return serializeVendorMenuItem(saved, fallbackLocation);
}

export async function setVendorMenuItemAvailability(
  vendorId: string,
  itemId: string,
  isAvailable: boolean,
): Promise<VendorMenuItemView> {
  assertItemId(itemId);

  const [fallbackLocation, item] = await Promise.all([
    loadVendorLocation(vendorId),
    setMenuItemAvailability({ itemId, vendorId, isAvailable }),
  ]);

  return serializeVendorMenuItem(item, fallbackLocation);
}

/**
 * Deletes an item only when no order references it.
 *
 * The item document is used as the shared write lock with `createOrder`:
 * both transactions write to the same item first, so MongoDB serializes them
 * with a write conflict. The losing transaction retries against the winner's
 * committed state and can never delete on a stale "no orders" snapshot.
 */
export async function deleteVendorMenuItem(vendorId: string, itemId: string): Promise<void> {
  assertItemId(itemId);

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // First database operation: take the lock and read the current item.
      const item = await MenuItemModel.findOneAndUpdate(
        { _id: itemId, vendorId },
        { $currentDate: { updatedAt: true } },
        { session, timestamps: false, returnDocument: "after" },
      ).lean();

      if (!item) {
        throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
      }

      // Any order (pending, accepted, rejected, cancelled) preserves history.
      const referenced = await OrderModel.findOne({ itemId: item._id })
        .session(session)
        .select("_id")
        .lean();

      if (referenced) {
        throw new AppError(
          409,
          "ITEM_HAS_ORDER_HISTORY",
          "This item has order history. Deactivate it instead of deleting it.",
        );
      }

      await MenuItemModel.deleteOne({ _id: item._id, vendorId }, { session });
    });
  } finally {
    await session.endSession();
  }
}

export { objectIdSchema, type MenuItemDocument };
