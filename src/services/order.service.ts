import mongoose, { Types, isValidObjectId } from "mongoose";
import { z } from "zod";
import type { MenuCategory, OrderStatus } from "../config/constants.js";
import { AppError } from "../lib/errors.js";
import { MenuItemModel } from "../models/menu-item.model.js";
import {
  OrderModel,
  normalizeDeliveryDate,
  type Order,
  type OrderDocument,
} from "../models/order.model.js";
import { UserModel } from "../models/user.model.js";

const objectIdString = z
  .string()
  .trim()
  .refine((value) => isValidObjectId(value), "A valid id is required.");

export const createOrderSchema = z
  .object({
    itemId: objectIdString,
    deliveryDate: z.coerce.date(),
    deliveryAddress: z
      .string()
      .trim()
      .min(5, "Delivery address must be at least 5 characters.")
      .max(500, "Delivery address must be at most 500 characters."),
    message: z
      .string()
      .trim()
      .max(1000, "Message must be at most 1000 characters.")
      .optional(),
  });

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export type TimelineState = "completed" | "current" | "upcoming";

export interface OrderTimelineStep {
  key: "placed" | "pending" | "accepted" | "rejected" | "cancelled";
  label: string;
  at: string | null;
  state: TimelineState;
}

export interface OrderItemSummary {
  id: string;
  name: string;
  imageUrl: string;
  price: number;
  category: MenuCategory;
}

export interface OrderVendorSummary {
  id: string;
  name: string;
  location: string | null;
}

export interface OrderView {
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
  item: OrderItemSummary | null;
  vendor: OrderVendorSummary | null;
  timeline: OrderTimelineStep[];
}

export interface OrderStats {
  total: number;
  pending: number;
  accepted: number;
  rejected: number;
  cancelled: number;
}

export interface OrderListResult {
  orders: OrderView[];
  stats: OrderStats;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrevious: boolean;
  };
}

type OrderTimelineSource = Pick<
  Order,
  "status" | "createdAt" | "acceptedAt" | "rejectedAt" | "cancelledAt"
>;

export type OrderRecord = Order & { _id: Types.ObjectId };

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

/**
 * The status timeline is derived entirely from stored timestamps so it can be
 * tested without a browser and never trusts a client-provided status.
 */
export function buildOrderTimeline(order: OrderTimelineSource): OrderTimelineStep[] {
  const steps: OrderTimelineStep[] = [
    {
      key: "placed",
      label: "Order placed",
      at: order.createdAt.toISOString(),
      state: "completed",
    },
    {
      key: "pending",
      label: "Awaiting vendor confirmation",
      at: order.createdAt.toISOString(),
      state: order.status === "pending" ? "current" : "completed",
    },
  ];

  if (order.status === "accepted") {
    steps.push({
      key: "accepted",
      label: "Order accepted",
      at: iso(order.acceptedAt),
      state: "completed",
    });
  } else if (order.status === "rejected") {
    steps.push({
      key: "rejected",
      label: "Order rejected",
      at: iso(order.rejectedAt),
      state: "completed",
    });
  } else if (order.status === "cancelled") {
    steps.push({
      key: "cancelled",
      label: "Order cancelled",
      at: iso(order.cancelledAt),
      state: "completed",
    });
  } else {
    steps.push(
      {
        key: "accepted",
        label: "Order accepted",
        at: null,
        state: "upcoming",
      },
      {
        key: "rejected",
        label: "Order rejected",
        at: null,
        state: "upcoming",
      },
    );
  }

  return steps;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: number }).code === 11000
  );
}

function duplicateOrderError(): AppError {
  return new AppError(
    409,
    "DUPLICATE_ORDER",
    "You already have an active order for this item on that delivery date.",
  );
}

function toOrderView(
  order: Pick<
    OrderRecord,
    | "_id"
    | "status"
    | "deliveryDate"
    | "deliveryAddress"
    | "message"
    | "createdAt"
    | "updatedAt"
    | "acceptedAt"
    | "rejectedAt"
    | "cancelledAt"
  >,
  item: OrderItemSummary | null,
  vendor: OrderVendorSummary | null,
): OrderView {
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
    item,
    vendor,
    timeline: buildOrderTimeline(order),
  };
}

async function hydrateOrderViews(orders: OrderRecord[]): Promise<OrderView[]> {
  if (orders.length === 0) return [];

  const itemIds = [...new Set(orders.map((order) => String(order.itemId)))];
  const vendorIds = [...new Set(orders.map((order) => String(order.vendorId)))];

  const [items, vendors] = await Promise.all([
    MenuItemModel.find({ _id: { $in: itemIds } })
      .select("_id name imageUrl price category")
      .lean(),
    UserModel.find({ _id: { $in: vendorIds } })
      .select("_id name businessName location")
      .lean(),
  ]);

  const itemById = new Map(items.map((item) => [String(item._id), item]));
  const vendorById = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));

  return orders.map((order) => {
    const item = itemById.get(String(order.itemId));
    const vendor = vendorById.get(String(order.vendorId));
    return toOrderView(
      order,
      item
        ? {
            id: String(item._id),
            name: item.name,
            imageUrl: item.imageUrl,
            price: item.price,
            category: item.category,
          }
        : null,
      vendor
        ? {
            id: String(vendor._id),
            name: vendor.businessName ?? vendor.name,
            location: vendor.location ?? null,
          }
        : null,
    );
  });
}

export async function getOrderStats(customerId: string): Promise<OrderStats> {
  const customerObjectId = new Types.ObjectId(customerId);
  const grouped = await OrderModel.aggregate<{ _id: OrderStatus; count: number }>([
    { $match: { customerId: customerObjectId } },
    { $group: { _id: "$status", count: { $sum: 1 } } },
  ]);

  const stats: OrderStats = {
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

export async function createOrder(
  customerId: string,
  input: CreateOrderInput,
): Promise<OrderView> {
  const deliveryDate = normalizeDeliveryDate(input.deliveryDate);
  const today = normalizeDeliveryDate(new Date());
  if (Number.isNaN(deliveryDate.getTime())) {
    throw new AppError(400, "INVALID_DELIVERY_DATE", "Choose a valid delivery date.");
  }
  if (deliveryDate.getTime() < today.getTime()) {
    throw new AppError(
      400,
      "DELIVERY_DATE_IN_PAST",
      "The delivery date cannot be in the past.",
    );
  }

  const customerObjectId = new Types.ObjectId(customerId);
  const itemObjectId = new Types.ObjectId(input.itemId);

  const session = await mongoose.startSession();
  let view: OrderView | null = null;

  try {
    try {
      await session.withTransaction(async () => {
        view = null;

        // First database operation: lock the item document and read its
        // current committed state. `deleteVendorMenuItem` takes the same lock,
        // so order creation and deletion are serialized by MongoDB.
        const item = await MenuItemModel.findOneAndUpdate(
          { _id: itemObjectId },
          { $currentDate: { updatedAt: true } },
          { session, timestamps: false, returnDocument: "after" },
        )
          .select(
            "_id vendorId name imageUrl price category location approvalStatus isAvailable",
          )
          .lean();

        if (!item) {
          throw new AppError(404, "ITEM_NOT_FOUND", "The menu item was not found.");
        }
        if (item.approvalStatus !== "approved" || !item.isAvailable) {
          throw new AppError(
            409,
            "ITEM_UNAVAILABLE",
            "This menu item is not currently available for ordering.",
          );
        }
        if (String(item.vendorId) === customerId) {
          throw new AppError(403, "SELF_ORDER", "You cannot order your own menu item.");
        }

        const vendor = await UserModel.findOne({
          _id: item.vendorId,
          role: "vendor",
          isBlocked: { $ne: true },
        })
          .session(session)
          .select("_id name businessName location")
          .lean();

        if (!vendor) {
          throw new AppError(
            409,
            "VENDOR_UNAVAILABLE",
            "This vendor is not currently accepting orders.",
          );
        }

        const duplicate = await OrderModel.findOne({
          customerId: customerObjectId,
          itemId: itemObjectId,
          deliveryDate,
          status: { $in: ["pending", "accepted"] },
        })
          .session(session)
          .select("_id")
          .lean();
        if (duplicate) throw duplicateOrderError();

        const [order] = await OrderModel.create(
          [
            {
              customerId: customerObjectId,
              vendorId: item.vendorId,
              itemId: itemObjectId,
              deliveryDate,
              deliveryAddress: input.deliveryAddress,
              message: input.message?.trim() ? input.message.trim() : null,
              status: "pending",
              acceptedAt: null,
              rejectedAt: null,
              cancelledAt: null,
            },
          ],
          { session },
        );

        if (!order) {
          throw new AppError(500, "ORDER_CREATE_FAILED", "The order could not be created.");
        }

        view = toOrderView(
          order,
          {
            id: String(item._id),
            name: item.name,
            imageUrl: item.imageUrl,
            price: item.price,
            category: item.category,
          },
          {
            id: String(vendor._id),
            name: vendor.businessName ?? vendor.name,
            location: vendor.location ?? null,
          },
        );
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) throw duplicateOrderError();
      throw error;
    }
  } finally {
    await session.endSession();
  }

  const result = view as OrderView | null;
  if (!result) {
    throw new AppError(500, "ORDER_CREATE_FAILED", "The order could not be created.");
  }
  return result;
}

export async function listCustomerOrders(
  customerId: string,
  options: { page: number; limit: number },
): Promise<OrderListResult> {
  const customerObjectId = new Types.ObjectId(customerId);
  const [total, orders, stats] = await Promise.all([
    OrderModel.countDocuments({ customerId: customerObjectId }),
    OrderModel.find({ customerId: customerObjectId })
      .sort({ createdAt: -1, _id: -1 })
      .skip((options.page - 1) * options.limit)
      .limit(options.limit)
      .lean(),
    getOrderStats(customerId),
  ]);

  const totalPages = total === 0 ? 0 : Math.ceil(total / options.limit);

  return {
    orders: await hydrateOrderViews(orders as unknown as OrderRecord[]),
    stats,
    pagination: {
      page: options.page,
      limit: options.limit,
      total,
      totalPages,
      hasNext: options.page < totalPages,
      hasPrevious: options.page > 1,
    },
  };
}

export async function getCustomerOrder(
  customerId: string,
  orderId: string,
): Promise<OrderView> {
  if (!isValidObjectId(orderId)) {
    throw new AppError(404, "ORDER_NOT_FOUND", "The order was not found.");
  }

  const order = await OrderModel.findOne({
    _id: orderId,
    customerId,
  }).lean();

  if (!order) {
    throw new AppError(404, "ORDER_NOT_FOUND", "The order was not found.");
  }

  const [view] = await hydrateOrderViews([order as unknown as OrderRecord]);
  return view!;
}

export async function cancelCustomerOrder(
  customerId: string,
  orderId: string,
): Promise<OrderView> {
  if (!isValidObjectId(orderId)) {
    throw new AppError(404, "ORDER_NOT_FOUND", "The order was not found.");
  }

  const existing = await OrderModel.findOne({
    _id: orderId,
    customerId,
  }).lean();

  if (!existing) {
    throw new AppError(404, "ORDER_NOT_FOUND", "The order was not found.");
  }
  if (existing.status !== "pending") {
    throw new AppError(
      409,
      "ORDER_NOT_PENDING",
      "Only pending orders can be cancelled.",
    );
  }

  const order = await OrderModel.findOneAndUpdate(
    { _id: orderId, customerId, status: "pending" },
    { $set: { status: "cancelled", cancelledAt: new Date() } },
    { returnDocument: "after" },
  ).lean();

  if (!order) {
    throw new AppError(
      409,
      "ORDER_NOT_PENDING",
      "Only pending orders can be cancelled.",
    );
  }

  const [view] = await hydrateOrderViews([order as unknown as OrderRecord]);
  return view!;
}
