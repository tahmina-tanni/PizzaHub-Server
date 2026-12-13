import { Types, isValidObjectId } from "mongoose";
import { z } from "zod";
import type { MenuCategory, OrderStatus } from "../config/constants.js";
import { AppError } from "../lib/errors.js";
import { MenuItemModel } from "../models/menu-item.model.js";
import { OrderModel, type Order } from "../models/order.model.js";
import { UserModel } from "../models/user.model.js";
import { buildOrderTimeline, type OrderRecord, type OrderTimelineStep } from "./order.service.js";

export const vendorOrderListQuerySchema = z.object({
  status: z.enum(["all", "pending", "accepted", "rejected", "cancelled"]).default("all"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const vendorOrderDecisionSchema = z.object({
  status: z.enum(["accepted", "rejected"]),
});

export type VendorOrderListQuery = z.infer<typeof vendorOrderListQuerySchema>;
export type VendorOrderDecisionInput = z.infer<typeof vendorOrderDecisionSchema>;

export interface VendorOrderCustomer {
  id: string;
  name: string;
  email: string;
}

export interface VendorOrderItem {
  id: string;
  name: string;
  imageUrl: string;
  price: number;
  category: MenuCategory;
  location: string | null;
}

export interface VendorOrderView {
  id: string;
  status: OrderStatus;
  deliveryDate: string;
  deliveryAddress: string;
  message: string | null;
  createdAt: string;
  updatedAt: string;
  acceptedAt: string | null;
  rejectedAt: string | null;
  cancelledAt: string | null;
  customer: VendorOrderCustomer | null;
  item: VendorOrderItem | null;
  timeline: OrderTimelineStep[];
}

export interface VendorOrderStats {
  total: number;
  pending: number;
  accepted: number;
  rejected: number;
  cancelled: number;
}

export interface VendorOrderListResult {
  orders: VendorOrderView[];
  stats: VendorOrderStats;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrevious: boolean;
  };
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function toVendorOrderView(
  order: OrderRecord,
  customer: VendorOrderCustomer | null,
  item: VendorOrderItem | null,
): VendorOrderView {
  return {
    id: String(order._id),
    status: order.status,
    deliveryDate: order.deliveryDate.toISOString(),
    deliveryAddress: order.deliveryAddress,
    message: order.message ?? null,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    acceptedAt: iso(order.acceptedAt),
    rejectedAt: iso(order.rejectedAt),
    cancelledAt: iso(order.cancelledAt),
    customer,
    item,
    timeline: buildOrderTimeline(order),
  };
}

async function hydrateVendorOrderViews(orders: OrderRecord[]): Promise<VendorOrderView[]> {
  if (orders.length === 0) return [];

  const customerIds = [...new Set(orders.map((order) => String(order.customerId)))];
  const itemIds = [...new Set(orders.map((order) => String(order.itemId)))];

  const [customers, items] = await Promise.all([
    UserModel.find({ _id: { $in: customerIds } })
      .select("_id name email")
      .lean(),
    MenuItemModel.find({ _id: { $in: itemIds } })
      .select("_id name imageUrl price category location")
      .lean(),
  ]);

  const customerById = new Map(customers.map((customer) => [String(customer._id), customer]));
  const itemById = new Map(items.map((item) => [String(item._id), item]));

  return orders.map((order) => {
    const customer = customerById.get(String(order.customerId));
    const item = itemById.get(String(order.itemId));
    return toVendorOrderView(
      order,
      customer
        ? {
            id: String(customer._id),
            name: customer.name,
            email: customer.email,
          }
        : null,
      item
        ? {
            id: String(item._id),
            name: item.name,
            imageUrl: item.imageUrl,
            price: item.price,
            category: item.category,
            location: item.location ?? null,
          }
        : null,
    );
  });
}

async function getVendorOrderStats(vendorId: string): Promise<VendorOrderStats> {
  const vendorObjectId = new Types.ObjectId(vendorId);
  const grouped = await OrderModel.aggregate<{ _id: OrderStatus; count: number }>([
    { $match: { vendorId: vendorObjectId } },
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ]);

  const stats: VendorOrderStats = {
    total: 0,
    pending: 0,
    accepted: 0,
    rejected: 0,
    cancelled: 0,
  };

  for (const entry of grouped) {
    stats[entry._id] = entry.count;
    stats.total += entry.count;
  }

  return stats;
}

export async function listVendorOrders(
  vendorId: string,
  query: VendorOrderListQuery,
): Promise<VendorOrderListResult> {
  const vendorObjectId = new Types.ObjectId(vendorId);
  const filter: Record<string, unknown> = { vendorId: vendorObjectId };
  if (query.status !== "all") filter.status = query.status;

  const [total, orders, stats] = await Promise.all([
    OrderModel.countDocuments(filter),
    OrderModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    getVendorOrderStats(vendorId),
  ]);

  const totalPages = total === 0 ? 0 : Math.ceil(total / query.limit);

  return {
    orders: await hydrateVendorOrderViews(orders as unknown as OrderRecord[]),
    stats,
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

export async function getVendorOrder(
  vendorId: string,
  orderId: string,
): Promise<VendorOrderView> {
  if (!isValidObjectId(orderId)) {
    throw new AppError(404, "ORDER_NOT_FOUND", "The order was not found.");
  }

  const order = await OrderModel.findOne({ _id: orderId, vendorId }).lean();
  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "The order was not found.");
  }

  const [view] = await hydrateVendorOrderViews([order as unknown as OrderRecord]);
  return view!;
}

/**
 * Pending orders can be decided exactly once. The conditional update is the
 * single point of truth, so concurrent accept/reject requests cannot both win.
 */
export async function decideVendorOrder(
  vendorId: string,
  orderId: string,
  decision: VendorOrderDecisionInput["status"],
): Promise<VendorOrderView> {
  if (!isValidObjectId(orderId)) {
    throw new AppError(404, "ORDER_NOT_FOUND", "The order was not found.");
  }

  const decisionField = decision === "accepted" ? "acceptedAt" : "rejectedAt";

  const order = await OrderModel.findOneAndUpdate(
    { _id: orderId, vendorId, status: "pending" },
    { $set: { status: decision, [decisionField]: new Date() } },
    { returnDocument: "after" },
  ).lean();

  if (!order) {
    const exists = await OrderModel.findOne({ _id: orderId, vendorId })
      .select("_id")
      .lean();
    if (exists) {
      throw new AppError(
        409,
        "ORDER_ALREADY_DECIDED",
        "This order has already been decided.",
      );
    }
    throw new AppError(404, "ORDER_NOT_FOUND", "The order was not found.");
  }

  const [view] = await hydrateVendorOrderViews([order as unknown as OrderRecord]);
  return view!;
}

export type { Order };
