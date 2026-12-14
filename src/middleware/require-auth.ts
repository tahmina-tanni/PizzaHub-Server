import type { NextFunction, Request, Response } from "express";
import { UserModel } from "../models/user.model.js";
import { AppError } from "../lib/errors.js";
import { verifyAccessToken } from "../lib/jwt.js";
import {
  isSubscriptionExpired,
  syncExpiredVendorSubscription,
} from "../services/vendor-limit.service.js";

function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, token] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return null;
  return token;
}

export async function requireAuth(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const token = bearerToken(req.headers.authorization);
    if (!token) {
      throw new AppError(401, "UNAUTHENTICATED", "A Bearer access token is required.");
    }

    let payload;
    try {
      payload = await verifyAccessToken(token);
    } catch {
      throw new AppError(401, "INVALID_TOKEN", "The access token is invalid or expired.");
    }

    if (!payload.sub) {
      throw new AppError(401, "INVALID_TOKEN", "The access token has no subject.");
    }

    // The JWT proves identity; authorization state is always re-read from the
    // same Better Auth-managed users collection so role/block changes apply
    // immediately instead of waiting for token expiry.
    const user = await UserModel.findById(payload.sub).lean();
    if (!user) {
      throw new AppError(401, "USER_NOT_FOUND", "The authenticated user no longer exists.");
    }
    if (user.isBlocked) {
      throw new AppError(403, "USER_BLOCKED", "This account has been blocked.");
    }

    let subscriptionPlan = user.subscriptionPlan;
    let subscriptionExpiresAt = user.subscriptionExpiresAt ?? null;

    if (
      isSubscriptionExpired({
        role: user.role,
        subscriptionPlan,
        subscriptionExpiresAt,
      }) ||
      (user.role !== "vendor" && (subscriptionPlan !== "free" || subscriptionExpiresAt !== null))
    ) {
      const synced = await syncExpiredVendorSubscription(user._id);
      subscriptionPlan = synced.subscriptionPlan;
      subscriptionExpiresAt = synced.subscriptionExpiresAt;
    }

    req.user = {
      id: String(user._id),
      email: user.email,
      name: user.name,
      role: user.role,
      isBlocked: user.isBlocked,
      businessName: user.businessName ?? null,
      location: user.location ?? null,
      subscriptionPlan,
      subscriptionExpiresAt,
    };

    next();
  } catch (error) {
    next(error);
  }
}
