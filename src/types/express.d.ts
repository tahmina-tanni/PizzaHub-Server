import type { SubscriptionPlan, UserRole } from "../config/constants.js";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  isBlocked: boolean;
  businessName: string | null;
  location: string | null;
  subscriptionPlan: SubscriptionPlan;
  subscriptionExpiresAt: Date | null;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export {};
