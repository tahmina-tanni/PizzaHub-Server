import { Schema, model, type HydratedDocument, type Types } from "mongoose";
import {
  DEFAULT_CURRENCY,
  SUBSCRIPTION_PLANS,
  TRANSACTION_STATUSES,
  TRANSACTION_TYPES,
  type SubscriptionPlan,
  type TransactionStatus,
  type TransactionType,
} from "../config/constants.js";

export interface Transaction {
  vendorId: Types.ObjectId;
  type: TransactionType;
  plan: SubscriptionPlan;
  amount: number;
  currency: string;
  status: TransactionStatus;
  stripeSessionId?: string | null;
  stripePaymentIntentId: string | null;
  stripeSubscriptionId?: string | null;
  stripeEventId?: string | null;
  paidAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type TransactionDocument = HydratedDocument<Transaction>;

function omitEmptyStripeId(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const TransactionSchema = new Schema<Transaction>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: { type: String, enum: TRANSACTION_TYPES, default: "subscription" },
    plan: { type: String, enum: SUBSCRIPTION_PLANS, required: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: DEFAULT_CURRENCY, uppercase: true, trim: true },
    status: { type: String, enum: TRANSACTION_STATUSES, default: "pending", index: true },
    // Omit nullish values so MongoDB's existing sparse unique index ignores rows
    // created before a Stripe Checkout Session ID is assigned.
    stripeSessionId: { type: String, unique: true, sparse: true, set: omitEmptyStripeId },
    stripePaymentIntentId: { type: String, default: null },
    stripeSubscriptionId: { type: String, default: null },
    stripeEventId: { type: String, set: omitEmptyStripeId },
    paidAt: { type: Date, default: null },
  },
  { collection: "transactions", timestamps: true },
);

TransactionSchema.index({ vendorId: 1, createdAt: -1 });
TransactionSchema.index(
  { stripeEventId: 1 },
  { unique: true, partialFilterExpression: { stripeEventId: { $type: "string" } } },
);

export const TransactionModel = model<Transaction>("Transaction", TransactionSchema);
