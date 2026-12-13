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
  stripeSessionId: string | null;
  stripePaymentIntentId: string | null;
  paidAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type TransactionDocument = HydratedDocument<Transaction>;

const TransactionSchema = new Schema<Transaction>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    type: { type: String, enum: TRANSACTION_TYPES, default: "subscription" },
    plan: { type: String, enum: SUBSCRIPTION_PLANS, required: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: DEFAULT_CURRENCY, uppercase: true, trim: true },
    status: { type: String, enum: TRANSACTION_STATUSES, default: "pending", index: true },
    stripeSessionId: { type: String, default: null, unique: true, sparse: true },
    stripePaymentIntentId: { type: String, default: null },
    paidAt: { type: Date, default: null },
  },
  { collection: "transactions", timestamps: true },
);

TransactionSchema.index({ vendorId: 1, createdAt: -1 });

export const TransactionModel = model<Transaction>("Transaction", TransactionSchema);
