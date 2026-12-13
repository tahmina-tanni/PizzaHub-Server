export const USER_ROLES = ["customer", "vendor", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const SUBSCRIPTION_PLANS = ["free", "premium"] as const;
export type SubscriptionPlan = (typeof SUBSCRIPTION_PLANS)[number];

export const MENU_APPROVAL_STATUSES = ["pending", "approved", "rejected"] as const;
export type MenuApprovalStatus = (typeof MENU_APPROVAL_STATUSES)[number];

/**
 * The four user-facing menu statuses are derived from two stored fields:
 *
 *   pending  -> approvalStatus "pending"
 *   rejected -> approvalStatus "rejected"
 *   approved -> approvalStatus "approved" + isAvailable true
 *   inactive -> approvalStatus "approved" + isAvailable false
 */
export const MENU_STATUSES = ["pending", "approved", "rejected", "inactive"] as const;
export type MenuStatus = (typeof MENU_STATUSES)[number];

export const ORDER_STATUSES = ["pending", "accepted", "rejected", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const MENU_CATEGORIES = [
  { value: "classic-pizza", label: "Classic Pizzas" },
  { value: "vegetarian-pizzas", label: "Vegetarian Pizzas" },
  { value: "meat-lovers", label: "Meat Lovers" },
  { value: "gourmet-pizza", label: "Specialty / Gourmet Pizzas" },
  { value: "sides", label: "Sides & Appetizers" },
  { value: "beverages-desserts", label: "Beverages & Desserts" },
] as const;

export type MenuCategory = (typeof MENU_CATEGORIES)[number]["value"];
export const MENU_CATEGORY_VALUES = MENU_CATEGORIES.map((category) => category.value) as [
  MenuCategory,
  ...MenuCategory[],
];

/** Free vendors may have at most this many active (approved + available) items. */
export const FREE_ACTIVE_ITEM_LIMIT = 3;

export const MENU_SORTS = ["newest", "price_asc", "price_desc"] as const;
export type MenuSort = (typeof MENU_SORTS)[number];

/** Vendor menu images are uploaded to ImgBB and served from its image CDN. */
export const IMGBB_IMAGE_HOST = "i.ibb.co";
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

export const DEFAULT_CURRENCY = "BDT";

export const TRANSACTION_TYPES = ["subscription"] as const;
export type TransactionType = (typeof TRANSACTION_TYPES)[number];

export const TRANSACTION_STATUSES = ["pending", "succeeded", "failed", "refunded"] as const;
export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

export interface MenuStatusFields {
  approvalStatus: MenuApprovalStatus;
  isAvailable: boolean;
}

export function deriveMenuStatus({ approvalStatus, isAvailable }: MenuStatusFields): MenuStatus {
  if (approvalStatus === "pending") return "pending";
  if (approvalStatus === "rejected") return "rejected";
  return isAvailable ? "approved" : "inactive";
}
