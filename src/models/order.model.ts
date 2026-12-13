import { Schema, model, type HydratedDocument, type Types } from "mongoose";
import { ORDER_STATUSES, type OrderStatus } from "../config/constants.js";

export interface Order {
  customerId: Types.ObjectId;
  vendorId: Types.ObjectId;
  itemId: Types.ObjectId;
  deliveryDate: Date;
  deliveryAddress: string;
  message: string | null;
  status: OrderStatus;
  acceptedAt: Date | null;
  rejectedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type OrderDocument = HydratedDocument<Order>;

/** Normalize a delivery date to UTC midnight so duplicate checks are date-based. */
export function normalizeDeliveryDate(value: Date): Date {
  return new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()),
  );
}

const OrderSchema = new Schema<Order>(
  {
    customerId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    itemId: { type: Schema.Types.ObjectId, ref: "MenuItem", required: true, index: true },
    deliveryDate: { type: Date, required: true },
    deliveryAddress: { type: String, required: true, trim: true, maxlength: 500 },
    message: { type: String, default: null, trim: true, maxlength: 1000 },
    status: { type: String, enum: ORDER_STATUSES, default: "pending", index: true },
    acceptedAt: { type: Date, default: null },
    rejectedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
  },
  { collection: "orders", timestamps: true },
);

OrderSchema.pre("validate", function () {
  if (this.deliveryDate) {
    this.deliveryDate = normalizeDeliveryDate(this.deliveryDate);
  }
});

/**
 * A customer may have only one pending/accepted order for the same item
 * and delivery date. Rejected and cancelled orders do not block a new one.
 */
OrderSchema.index(
  { customerId: 1, itemId: 1, deliveryDate: 1 },
  {
    unique: true,
    name: "uniq_active_order_per_item_date",
    partialFilterExpression: { status: { $in: ["pending", "accepted"] } },
  },
);

export const OrderModel = model<Order>("Order", OrderSchema);
