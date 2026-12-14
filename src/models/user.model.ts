import { Schema, model, type HydratedDocument } from "mongoose";
import {
  SUBSCRIPTION_PLANS,
  USER_ROLES,
  type SubscriptionPlan,
  type UserRole,
} from "../config/constants.js";

/**
 * Business-facing view of Better Auth's `users` collection.
 *
 * Better Auth owns this collection and every authentication field
 * (email, password hash, sessions, OAuth accounts). This schema only
 * describes the fields PizzaHub reads or writes, and it explicitly
 * opts out of collection creation and index management so Mongoose can
 * never create a second identity collection or race Better Auth indexes.
 */
export interface User {
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  role: UserRole;
  isBlocked: boolean;
  businessName: string | null;
  location: string | null;
  subscriptionPlan: SubscriptionPlan;
  subscriptionExpiresAt: Date | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type UserDocument = HydratedDocument<User>;

const UserSchema = new Schema<User>(
  {
    name: { type: String, required: true },
    email: { type: String, required: true },
    emailVerified: { type: Boolean, default: false },
    image: { type: String, default: null },
    role: { type: String, enum: USER_ROLES, default: "customer" },
    isBlocked: { type: Boolean, default: false },
    businessName: { type: String, default: null },
    location: { type: String, default: null, trim: true },
    subscriptionPlan: { type: String, enum: SUBSCRIPTION_PLANS, default: "free" },
    subscriptionExpiresAt: { type: Date, default: null },
    stripeCustomerId: { type: String, default: null, trim: true },
    stripeSubscriptionId: { type: String, default: null, trim: true },
  },
  {
    collection: "users",
    autoCreate: false,
    autoIndex: false,
    strict: false,
    minimize: false,
    timestamps: false,
    versionKey: false,
  },
);

export const UserModel = model<User>("User", UserSchema);
