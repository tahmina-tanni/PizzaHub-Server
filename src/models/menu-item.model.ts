import { Schema, model, type HydratedDocument, type Types } from "mongoose";
import {
  MENU_APPROVAL_STATUSES,
  MENU_CATEGORY_VALUES,
  deriveMenuStatus,
  type MenuApprovalStatus,
  type MenuCategory,
  type MenuStatus,
} from "../config/constants.js";

export interface MenuItem {
  vendorId: Types.ObjectId;
  name: string;
  description: string;
  price: number;
  category: MenuCategory;
  location: string | null;
  imageUrl: string;
  approvalStatus: MenuApprovalStatus;
  isAvailable: boolean;
  rejectionReason: string | null;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  status: MenuStatus;
}

export type MenuItemDocument = HydratedDocument<MenuItem>;

const MenuItemSchema = new Schema<MenuItem>(
  {
    vendorId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, required: true, trim: true, maxlength: 2000 },
    price: { type: Number, required: true, min: 0 },
    category: { type: String, enum: MENU_CATEGORY_VALUES, required: true, index: true },
    location: { type: String, default: null, trim: true, maxlength: 120 },
    imageUrl: { type: String, required: true, trim: true },
    approvalStatus: {
      type: String,
      enum: MENU_APPROVAL_STATUSES,
      default: "pending",
      index: true,
    },
    isAvailable: { type: Boolean, default: true },
    rejectionReason: { type: String, default: null },
    approvedAt: { type: Date, default: null },
  },
  {
    collection: "menuItems",
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

MenuItemSchema.virtual("status").get(function (this: MenuItemDocument): MenuStatus {
  return deriveMenuStatus({
    approvalStatus: this.approvalStatus,
    isAvailable: this.isAvailable,
  });
});

MenuItemSchema.index({ vendorId: 1, approvalStatus: 1, isAvailable: 1 });

export const MenuItemModel = model<MenuItem>("MenuItem", MenuItemSchema);
