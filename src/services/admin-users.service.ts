import { isValidObjectId } from "mongoose";
import { z } from "zod";
import type { SubscriptionPlan, UserRole } from "../config/constants.js";
import { AppError } from "../lib/errors.js";
import { UserModel } from "../models/user.model.js";
import {
  isSubscriptionExpired,
  syncExpiredVendorSubscriptions,
} from "./vendor-limit.service.js";

export const adminUserListQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  role: z.enum(["all", "customer", "vendor", "admin"]).default("all"),
  status: z.enum(["all", "active", "blocked"]).default("all"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

export const adminBlockUserSchema = z.object({
  isBlocked: z.boolean(),
});

export type AdminUserListQuery = z.infer<typeof adminUserListQuerySchema>;

export interface AdminUserView {
  id: string;
  name: string;
  email: string;
  image: string | null;
  role: UserRole;
  isBlocked: boolean;
  businessName: string | null;
  location: string | null;
  subscriptionPlan: SubscriptionPlan;
  subscriptionExpiresAt: string | null;
  createdAt: string | null;
}

export interface AdminUserListResult {
  users: AdminUserView[];
  counts: {
    all: number;
    customer: number;
    vendor: number;
    admin: number;
    blocked: number;
  };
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

function serializeAdminUser(user: {
  _id: unknown;
  name: string;
  email: string;
  image?: string | null;
  role: UserRole;
  isBlocked: boolean;
  businessName?: string | null;
  location?: string | null;
  subscriptionPlan: SubscriptionPlan;
  subscriptionExpiresAt?: Date | null;
  createdAt?: Date | null;
}): AdminUserView {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    image: user.image ?? null,
    role: user.role,
    isBlocked: Boolean(user.isBlocked),
    businessName: user.businessName ?? null,
    location: user.location ?? null,
    subscriptionPlan: user.subscriptionPlan ?? "free",
    subscriptionExpiresAt: user.subscriptionExpiresAt
      ? new Date(user.subscriptionExpiresAt).toISOString()
      : null,
    createdAt: user.createdAt ? new Date(user.createdAt).toISOString() : null,
  };
}

const USER_LIST_FIELDS =
  "_id name email image role isBlocked businessName location subscriptionPlan subscriptionExpiresAt createdAt";

export async function listAdminUsers(query: AdminUserListQuery): Promise<AdminUserListResult> {
  const filter: Record<string, unknown> = {};
  if (query.role !== "all") filter.role = query.role;
  if (query.status === "blocked") filter.isBlocked = true;
  else if (query.status === "active") filter.isBlocked = { $ne: true };

  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), "i");
    filter.$or = [{ name: regex }, { email: regex }, { businessName: regex }];
  }

  const [total, users, all, customer, vendor, admin, blocked] = await Promise.all([
    UserModel.countDocuments(filter),
    UserModel.find(filter)
      .select(USER_LIST_FIELDS)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    UserModel.countDocuments({}),
    UserModel.countDocuments({ role: "customer" }),
    UserModel.countDocuments({ role: "vendor" }),
    UserModel.countDocuments({ role: "admin" }),
    UserModel.countDocuments({ isBlocked: true }),
  ]);

  const totalPages = total === 0 ? 0 : Math.ceil(total / query.limit);

  const now = new Date();
  const staleIds = users
    .filter(
      (user) =>
        isSubscriptionExpired(
          {
            role: user.role,
            subscriptionPlan: user.subscriptionPlan ?? "free",
            subscriptionExpiresAt: user.subscriptionExpiresAt ?? null,
          },
          now,
        ) ||
        (user.role !== "vendor" &&
          ((user.subscriptionPlan ?? "free") !== "free" || user.subscriptionExpiresAt != null)),
    )
    .map((user) => String(user._id));

  const synced =
    staleIds.length > 0 ? await syncExpiredVendorSubscriptions(staleIds, now) : null;

  return {
    users: users.map((user) => {
      const update = synced?.get(String(user._id));
      const normalized = update
        ? {
            ...user,
            subscriptionPlan: update.subscriptionPlan,
            subscriptionExpiresAt: update.subscriptionExpiresAt,
          }
        : user;
      return serializeAdminUser(normalized);
    }),
    counts: { all, customer, vendor, admin, blocked },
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

export async function setAdminUserBlocked(
  targetUserId: string,
  adminId: string,
  isBlocked: boolean,
): Promise<AdminUserView> {
  if (!isValidObjectId(targetUserId)) {
    throw new AppError(404, "USER_NOT_FOUND", "The user account was not found.");
  }

  if (targetUserId === adminId) {
    throw new AppError(
      409,
      "CANNOT_BLOCK_SELF",
      "You cannot block or unblock your own administrator account.",
    );
  }

  // Administrator accounts can never be blocked by another administrator.
  // The role condition is part of the update filter so a concurrent promotion
  // cannot slip through. Unblocking stays allowed so a previously blocked
  // administrator can still be restored.
  const updated = await UserModel.findOneAndUpdate(
    isBlocked ? { _id: targetUserId, role: { $ne: "admin" } } : { _id: targetUserId },
    { $set: { isBlocked } },
    { returnDocument: "after" },
  )
    .select(USER_LIST_FIELDS)
    .lean();

  if (!updated) {
    if (isBlocked && (await UserModel.exists({ _id: targetUserId, role: "admin" }))) {
      throw new AppError(
        403,
        "CANNOT_BLOCK_ADMIN",
        "Administrator accounts cannot be blocked.",
      );
    }
    throw new AppError(404, "USER_NOT_FOUND", "The user account was not found.");
  }

  return serializeAdminUser(updated);
}
