import request from "supertest";
import type { Server } from "node:http";
import { Types } from "mongoose";
import type { MenuCategory } from "../../src/config/constants.js";
import { MenuItemModel } from "../../src/models/menu-item.model.js";
import { UserModel, type UserDocument } from "../../src/models/user.model.js";

export const TEST_ORIGIN = "http://localhost:3000";

let sequence = 0;

export interface CreateAccountOptions {
  role?: "customer" | "vendor" | "admin";
  name?: string;
  businessName?: string;
  location?: string;
  isBlocked?: boolean;
  plan?: "free" | "premium";
}

export interface AuthAccount {
  id: string;
  email: string;
  token: string;
}

/**
 * Creates a real Better Auth account through the HTTP API, applies the
 * business fields the public signup cannot set (admin role, blocking), and
 * returns a freshly issued JWT.
 */
export async function createAuthAccount(
  server: Server,
  options: CreateAccountOptions = {},
): Promise<AuthAccount> {
  sequence += 1;
  const role = options.role ?? "customer";
  const signupRole = role === "admin" ? "customer" : role;
  const email = `account-${sequence}-${Date.now()}@example.com`;
  const password = "TestPass123!";
  const agent = request.agent(server);

  const signup = await agent
    .post("/api/auth/sign-up/email")
    .set("Origin", TEST_ORIGIN)
    .send({
      email,
      password,
      name: options.name ?? `Account ${sequence}`,
      role: signupRole,
      businessName:
        signupRole === "vendor" ? (options.businessName ?? `Kitchen ${sequence}`) : undefined,
      location: options.location,
    })
    .expect(200);

  const id = signup.body.user.id as string;
  const update: Record<string, unknown> = {};
  if (role === "admin") update.role = "admin";
  if (options.isBlocked !== undefined) update.isBlocked = options.isBlocked;
  if (options.plan !== undefined) update.subscriptionPlan = options.plan;
  if (options.location !== undefined) update.location = options.location;
  if (options.businessName !== undefined) update.businessName = options.businessName;
  if (Object.keys(update).length > 0) {
    await UserModel.updateOne({ _id: id }, { $set: update });
  }

  const tokenResponse = await agent.get("/api/auth/token").expect(200);

  return { id, email, token: tokenResponse.body.token as string };
}

export async function createBusinessUser(options: {
  role: "vendor" | "admin";
  businessName?: string;
  location?: string | null;
  isBlocked?: boolean;
  plan?: "free" | "premium";
}): Promise<UserDocument> {
  sequence += 1;
  return UserModel.create({
    _id: new Types.ObjectId(),
    name: `Business ${sequence}`,
    email: `business-${sequence}-${Date.now()}@example.com`,
    emailVerified: true,
    role: options.role,
    isBlocked: options.isBlocked ?? false,
    businessName:
      options.role === "vendor" ? (options.businessName ?? `Kitchen ${sequence}`) : null,
    location: options.location ?? null,
    subscriptionPlan: options.plan ?? "free",
    subscriptionExpiresAt: null,
  });
}

export async function createMenuItem(
  vendorId: string | Types.ObjectId,
  overrides: {
    name?: string;
    price?: number;
    category?: MenuCategory;
    approvalStatus?: "pending" | "approved" | "rejected";
    isAvailable?: boolean;
    imageUrl?: string;
  } = {},
) {
  sequence += 1;
  const approvalStatus = overrides.approvalStatus ?? "approved";
  return MenuItemModel.create({
    vendorId,
    name: overrides.name ?? `Pizza ${sequence}`,
    description: "A test menu item",
    price: overrides.price ?? 500,
    category: overrides.category ?? "classic-pizza",
    imageUrl: overrides.imageUrl ?? "https://example.com/pizza.png",
    approvalStatus,
    isAvailable: overrides.isAvailable ?? true,
    approvedAt: approvalStatus === "approved" ? new Date() : null,
  });
}

export function futureDate(daysFromNow = 1): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + daysFromNow);
  return date.toISOString().slice(0, 10);
}
