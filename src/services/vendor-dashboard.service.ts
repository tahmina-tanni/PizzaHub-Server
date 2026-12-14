import { Types } from "mongoose";
import type { OrderStatus, SubscriptionPlan } from "../config/constants.js";
import { FREE_ACTIVE_ITEM_LIMIT } from "../config/constants.js";
import { AppError } from "../lib/errors.js";
import { MenuItemModel } from "../models/menu-item.model.js";
import { OrderModel } from "../models/order.model.js";
import { UserModel } from "../models/user.model.js";
import { isPremiumVendor, syncExpiredVendorSubscription } from "./vendor-limit.service.js";

export interface VendorOverviewCounts {
  total: number;
  active: number;
  pending: number;
  inactive: number;
  rejected: number;
}

export interface VendorOverviewOrders {
  total: number;
  pending: number;
  accepted: number;
  rejected: number;
  cancelled: number;
}

export interface VendorOverviewPlan {
  subscriptionPlan: SubscriptionPlan;
  subscriptionExpiresAt: string | null;
  isPremium: boolean;
  activeLimit: number | null;
  activeItemCount: number;
}

export interface VendorOverviewDay {
  date: string;
  count: number;
}

export interface VendorOverview {
  items: VendorOverviewCounts;
  orders: VendorOverviewOrders;
  plan: VendorOverviewPlan;
  ordersLast7Days: VendorOverviewDay[];
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function formatUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export async function getVendorOverview(vendorId: string): Promise<VendorOverview> {
  const vendorObjectId = new Types.ObjectId(vendorId);

  await syncExpiredVendorSubscription(vendorObjectId);

  const vendor = await UserModel.findOne({ _id: vendorObjectId, role: "vendor" })
    .select("isBlocked subscriptionPlan subscriptionExpiresAt")
    .lean();

  if (!vendor) {
    throw new AppError(404, "VENDOR_NOT_FOUND", "The vendor account was not found.");
  }

  const today = startOfUtcDay(new Date());
  const seriesStart = new Date(today);
  seriesStart.setUTCDate(seriesStart.getUTCDate() - 6);

  const [
    totalItems,
    activeItems,
    pendingItems,
    inactiveItems,
    rejectedItems,
    orderGroups,
    dailyGroups,
  ] = await Promise.all([
    MenuItemModel.countDocuments({ vendorId: vendorObjectId }),
    MenuItemModel.countDocuments({
      vendorId: vendorObjectId,
      approvalStatus: "approved",
      isAvailable: true,
    }),
    MenuItemModel.countDocuments({ vendorId: vendorObjectId, approvalStatus: "pending" }),
    MenuItemModel.countDocuments({
      vendorId: vendorObjectId,
      approvalStatus: "approved",
      isAvailable: false,
    }),
    MenuItemModel.countDocuments({ vendorId: vendorObjectId, approvalStatus: "rejected" }),
    OrderModel.aggregate<{ _id: OrderStatus; count: number }>([
      { $match: { vendorId: vendorObjectId } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    OrderModel.aggregate<{ _id: string; count: number }>([
      { $match: { vendorId: vendorObjectId, createdAt: { $gte: seriesStart } } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "UTC" } },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const orders: VendorOverviewOrders = {
    total: 0,
    pending: 0,
    accepted: 0,
    rejected: 0,
    cancelled: 0,
  };
  for (const entry of orderGroups) {
    orders[entry._id] = entry.count;
    orders.total += entry.count;
  }

  const countByDay = new Map(dailyGroups.map((entry) => [entry._id, entry.count]));
  const ordersLast7Days: VendorOverviewDay[] = [];
  for (let offset = 0; offset < 7; offset += 1) {
    const day = new Date(seriesStart);
    day.setUTCDate(seriesStart.getUTCDate() + offset);
    const key = formatUtcDay(day);
    ordersLast7Days.push({ date: key, count: countByDay.get(key) ?? 0 });
  }

  const subscriptionExpiresAt = vendor.subscriptionExpiresAt ?? null;
  const isPremium = isPremiumVendor({
    role: "vendor",
    isBlocked: Boolean(vendor.isBlocked),
    subscriptionPlan: vendor.subscriptionPlan,
    subscriptionExpiresAt,
  });

  return {
    items: {
      total: totalItems,
      active: activeItems,
      pending: pendingItems,
      inactive: inactiveItems,
      rejected: rejectedItems,
    },
    orders,
    plan: {
      subscriptionPlan: vendor.subscriptionPlan,
      subscriptionExpiresAt: subscriptionExpiresAt
        ? subscriptionExpiresAt.toISOString()
        : null,
      isPremium,
      activeLimit: isPremium ? null : FREE_ACTIVE_ITEM_LIMIT,
      activeItemCount: activeItems,
    },
    ordersLast7Days,
  };
}
