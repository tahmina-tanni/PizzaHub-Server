import { Router, type NextFunction, type Request, type Response } from "express";
import { requireAuth } from "../middleware/require-auth.js";
import { requireRole } from "../middleware/require-role.js";
import {
  getCustomerProfile,
  updateCustomerProfile,
  updateProfileSchema,
} from "../services/profile.service.js";

export const profileRouter = Router();

profileRouter.use(requireAuth, requireRole("customer"));

profileRouter.get(
  "/",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json({ profile: await getCustomerProfile(req.user!.id) });
    } catch (error) {
      next(error);
    }
  },
);

profileRouter.patch(
  "/",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = updateProfileSchema.parse(req.body);
      res.status(200).json({
        profile: await updateCustomerProfile(req.user!.id, input),
      });
    } catch (error) {
      next(error);
    }
  },
);
