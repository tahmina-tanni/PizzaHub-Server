import { z } from "zod";
import type { SubscriptionPlan, TransactionStatus, TransactionType } from "../config/constants.js";
import { TransactionModel } from "../models/transaction.model.js";
import { UserModel } from "../models/user.model.js";

export const adminTransactionListQuerySchema = z.object({
  status: z.enum(["all", "pending", "succeeded", "failed", "refunded"]).default("all"),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

export type AdminTransactionListQuery = z.infer<typeof adminTransactionListQuerySchema>;

export interface AdminTransactionVendor {
  id: string;
  name: string;
  email: string;
  businessName: string | null;
}

export interface AdminTransactionView {
  id: string;
  type: TransactionType;
  plan: SubscriptionPlan;
  amount: number;
  currency: string;
  status: TransactionStatus;
  stripeSessionId: string | null;
  stripePaymentIntentId: string | null;
  paidAt: string | null;
  createdAt: string;
  vendor: AdminTransactionVendor | null;
}

export interface AdminTransactionListResult {
  transactions: AdminTransactionView[];
  counts: {
    all: number;
    pending: number;
    succeeded: number;
    failed: number;
    refunded: number;
  };
  totalRevenue: number;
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

export async function listAdminTransactions(
  query: AdminTransactionListQuery,
): Promise<AdminTransactionListResult> {
  const filter: Record<string, unknown> = {};
  if (query.status !== "all") {
    filter.status = query.status;
  }

  if (query.search) {
    const regex = new RegExp(escapeRegex(query.search), "i");
    const matchingVendors = await UserModel.find({
      role: "vendor",
      $or: [{ name: regex }, { email: regex }, { businessName: regex }],
    })
      .select("_id")
      .lean();
    const vendorIds = matchingVendors.map((vendor) => vendor._id);

    filter.$or = [
      { stripeSessionId: regex },
      ...(vendorIds.length > 0 ? [{ vendorId: { $in: vendorIds } }] : []),
    ];
  }

  const [total, records, grouped] = await Promise.all([
    TransactionModel.countDocuments(filter),
    TransactionModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit)
      .lean(),
    TransactionModel.aggregate<{
      _id: TransactionStatus;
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

  const vendorIds = [...new Set(records.map((record) => String(record.vendorId)))];
  const vendors =
    vendorIds.length > 0
      ? await UserModel.find({ _id: { $in: vendorIds } })
          .select("_id name email businessName")
          .lean()
      : [];
  const vendorById = new Map(vendors.map((vendor) => [String(vendor._id), vendor]));

  const counts = {
    all: 0,
    pending: 0,
    succeeded: 0,
    failed: 0,
    refunded: 0,
  };
  let totalRevenue = 0;

  for (const entry of grouped) {
    counts[entry._id] = entry.count;
    counts.all += entry.count;
    if (entry._id === "succeeded") {
      totalRevenue = entry.amount;
    }
  }

  const totalPages = total === 0 ? 0 : Math.ceil(total / query.limit);

  return {
    transactions: records.map((record) => {
      const vendor = vendorById.get(String(record.vendorId));
      return {
        id: String(record._id),
        type: record.type,
        plan: record.plan,
        amount: record.amount,
        currency: record.currency,
        status: record.status,
        stripeSessionId: record.stripeSessionId ?? null,
        stripePaymentIntentId: record.stripePaymentIntentId ?? null,
        paidAt: record.paidAt ? record.paidAt.toISOString() : null,
        createdAt: record.createdAt.toISOString(),
        vendor: vendor
          ? {
              id: String(vendor._id),
              name: vendor.businessName ?? vendor.name,
              email: vendor.email,
              businessName: vendor.businessName ?? null,
            }
          : null,
      };
    }),
    counts,
    totalRevenue,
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
