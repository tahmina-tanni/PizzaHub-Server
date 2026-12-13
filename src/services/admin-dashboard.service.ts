import type { OrderStatus } from "../config/constants.js";
import { MenuItemModel } from "../models/menu-item.model.js";
import { OrderModel } from "../models/order.model.js";
import { TransactionModel } from "../models/transaction.model.js";
import { UserModel } from "../models/user.model.js";

export interface AdminOverview {
  users: {
    total: number;
    customers: number;
    vendors: number;
    admins: number;
    blocked: number;
  };
  menuItems: {
    total: number;
    pending: number;
    active: number;
    inactive: number;
    rejected: number;
  };
  orders: {
    total: number;
    pending: number;
    accepted: number;
    rejected: number;
    cancelled: number;
  };
  transactions: {
    total: number;
    succeeded: number;
    pending: number;
    failed: number;
    refunded: number;
    totalRevenue: number;
  };
  ordersLast7Days: Array<{
    date: string;
    count: number;
  }>;
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function formatUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export async function getAdminOverview(): Promise<AdminOverview> {
  const today = startOfUtcDay(new Date());
  const seriesStart = new Date(today);
  seriesStart.setUTCDate(seriesStart.getUTCDate() - 6);

  const [
    totalUsers,
    customers,
    vendors,
    admins,
    blockedUsers,
    totalMenuItems,
    pendingMenuItems,
    activeMenuItems,
    inactiveMenuItems,
    rejectedMenuItems,
    orderGroups,
    dailyOrderGroups,
    txGroups,
  ] = await Promise.all([
    UserModel.countDocuments({}),
    UserModel.countDocuments({ role: "customer" }),
    UserModel.countDocuments({ role: "vendor" }),
    UserModel.countDocuments({ role: "admin" }),
    UserModel.countDocuments({ isBlocked: true }),
    MenuItemModel.countDocuments({}),
    MenuItemModel.countDocuments({ approvalStatus: "pending" }),
    MenuItemModel.countDocuments({ approvalStatus: "approved", isAvailable: true }),
    MenuItemModel.countDocuments({ approvalStatus: "approved", isAvailable: false }),
    MenuItemModel.countDocuments({ approvalStatus: "rejected" }),
    OrderModel.aggregate<{ _id: OrderStatus; count: number }>([
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    OrderModel.aggregate<{ _id: string; count: number }>([
      { $match: { createdAt: { $gte: seriesStart } } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "UTC" } },
          count: { $sum: 1 },
        },
      },
    ]),
    TransactionModel.aggregate<{
      _id: "pending" | "succeeded" | "failed" | "refunded";
      count: number;
      amount: number;
    }>([
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          amount: { $sum: "$amount" },
        },
      },
    ]),
  ]);

  const orders: AdminOverview["orders"] = {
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

  const countByDay = new Map(dailyOrderGroups.map((entry) => [entry._id, entry.count]));
  const ordersLast7Days: AdminOverview["ordersLast7Days"] = [];
  for (let offset = 0; offset < 7; offset += 1) {
    const day = new Date(seriesStart);
    day.setUTCDate(seriesStart.getUTCDate() + offset);
    const key = formatUtcDay(day);
    ordersLast7Days.push({ date: key, count: countByDay.get(key) ?? 0 });
  }

  const transactions: AdminOverview["transactions"] = {
    total: 0,
    succeeded: 0,
    pending: 0,
    failed: 0,
    refunded: 0,
    totalRevenue: 0,
  };
  for (const entry of txGroups) {
    transactions[entry._id] = entry.count;
    transactions.total += entry.count;
    if (entry._id === "succeeded") {
      transactions.totalRevenue = entry.amount;
    }
  }

  return {
    users: {
      total: totalUsers,
      customers,
      vendors,
      admins,
      blocked: blockedUsers,
    },
    menuItems: {
      total: totalMenuItems,
      pending: pendingMenuItems,
      active: activeMenuItems,
      inactive: inactiveMenuItems,
      rejected: rejectedMenuItems,
    },
    orders,
    transactions,
    ordersLast7Days,
  };
}
