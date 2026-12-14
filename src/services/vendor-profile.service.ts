import { z } from "zod";
import { AppError } from "../lib/errors.js";
import { UserModel } from "../models/user.model.js";
import { isPremiumVendor, syncExpiredVendorSubscription } from "./vendor-limit.service.js";
import { isImgbbImageUrl } from "./media.service.js";

const imageSchema = z
  .string()
  .trim()
  .max(500, "The image URL is too long.")
  .refine(
    (value) => value === "" || isImgbbImageUrl(value),
    "Upload the image through PizzaHub before saving.",
  );

/**
 * Vendors may only edit their public profile fields. Role, blocked state,
 * subscription plan/expiry, and email are never accepted here.
 */
export const updateVendorProfileSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters.").max(80).optional(),
    businessName: z
      .string()
      .trim()
      .min(2, "Business name must be at least 2 characters.")
      .max(120)
      .optional(),
    location: z
      .string()
      .trim()
      .min(2, "Location must be at least 2 characters.")
      .max(120)
      .optional(),
    image: imageSchema.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one profile field to update.",
  });

export type UpdateVendorProfileInput = z.infer<typeof updateVendorProfileSchema>;

export interface VendorProfile {
  id: string;
  name: string;
  email: string;
  businessName: string | null;
  location: string | null;
  image: string | null;
  role: string;
  subscriptionPlan: string;
  subscriptionExpiresAt: string | null;
  isPremium: boolean;
  memberSince: string | null;
}

interface VendorSource {
  _id: unknown;
  name: string;
  email: string;
  businessName?: string | null;
  location?: string | null;
  image?: string | null;
  role: string;
  isBlocked?: boolean;
  subscriptionPlan: "free" | "premium";
  subscriptionExpiresAt?: Date | null;
  createdAt?: Date | null;
}

function toVendorProfile(user: VendorSource): VendorProfile {
  const subscriptionExpiresAt = user.subscriptionExpiresAt ?? null;
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    businessName: user.businessName ?? null,
    location: user.location ?? null,
    image: user.image ?? null,
    role: user.role,
    subscriptionPlan: user.subscriptionPlan,
    subscriptionExpiresAt: subscriptionExpiresAt ? subscriptionExpiresAt.toISOString() : null,
    isPremium: isPremiumVendor({
      role: "vendor",
      isBlocked: Boolean(user.isBlocked),
      subscriptionPlan: user.subscriptionPlan,
      subscriptionExpiresAt,
    }),
    memberSince: user.createdAt ? new Date(user.createdAt).toISOString() : null,
  };
}

const VENDOR_PROFILE_FIELDS =
  "name email businessName location image role isBlocked subscriptionPlan subscriptionExpiresAt createdAt";

export async function getVendorProfile(vendorId: string): Promise<VendorProfile> {
  await syncExpiredVendorSubscription(vendorId);

  const vendor = await UserModel.findOne({ _id: vendorId, role: "vendor" })
    .select(VENDOR_PROFILE_FIELDS)
    .lean();

  if (!vendor) {
    throw new AppError(404, "VENDOR_NOT_FOUND", "The vendor profile was not found.");
  }

  return toVendorProfile(vendor);
}

export async function updateVendorProfile(
  vendorId: string,
  input: UpdateVendorProfileInput,
): Promise<VendorProfile> {
  const update: Record<string, unknown> = {};
  if (input.name !== undefined) update.name = input.name;
  if (input.businessName !== undefined) update.businessName = input.businessName;
  if (input.location !== undefined) update.location = input.location;
  if (input.image !== undefined) update.image = input.image === "" ? null : input.image;

  const vendor = await UserModel.findOneAndUpdate(
    { _id: vendorId, role: "vendor" },
    { $set: update },
    { returnDocument: "after" },
  )
    .select(VENDOR_PROFILE_FIELDS)
    .lean();

  if (!vendor) {
    throw new AppError(404, "VENDOR_NOT_FOUND", "The vendor profile was not found.");
  }

  return toVendorProfile(vendor);
}
