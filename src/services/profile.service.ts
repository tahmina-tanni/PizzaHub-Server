import { z } from "zod";
import { AppError } from "../lib/errors.js";
import { UserModel } from "../models/user.model.js";

/**
 * Only the display name is customer-editable. Email is intentionally excluded:
 * changing it must go through Better Auth's verified email-change workflow so
 * that `emailVerified`, sessions, and account records stay consistent.
 */
export const updateProfileSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Name must be at least 2 characters.")
    .max(80, "Name must be at most 80 characters."),
});

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

export interface CustomerProfile {
  id: string;
  name: string;
  email: string;
  role: string;
  isBlocked: boolean;
  memberSince: string | null;
}

interface ProfileSource {
  _id: unknown;
  name: string;
  email: string;
  role: string;
  isBlocked: boolean;
  createdAt?: Date | null;
}

function toProfile(user: ProfileSource): CustomerProfile {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    isBlocked: user.isBlocked,
    memberSince: user.createdAt ? new Date(user.createdAt).toISOString() : null,
  };
}

export async function getCustomerProfile(userId: string): Promise<CustomerProfile> {
  const user = await UserModel.findById(userId)
    .select("name email role isBlocked createdAt")
    .lean();

  if (!user) {
    throw new AppError(404, "USER_NOT_FOUND", "The profile was not found.");
  }

  return toProfile(user);
}

/**
 * Only the name is written. Email is read-only, and role, blocked status,
 * plan, and every other business field are ignored even if a client sends
 * them, because the update object is built from the validated name only.
 */
export async function updateCustomerProfile(
  userId: string,
  input: UpdateProfileInput,
): Promise<CustomerProfile> {
  const user = await UserModel.findByIdAndUpdate(
    userId,
    { $set: { name: input.name } },
    { returnDocument: "after" },
  )
    .select("name email role isBlocked createdAt")
    .lean();

  if (!user) {
    throw new AppError(404, "USER_NOT_FOUND", "The profile was not found.");
  }

  return toProfile(user);
}
