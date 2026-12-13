import { Router, type NextFunction, type Request, type Response } from "express";
import { requireAuth } from "../middleware/require-auth.js";
import { requireRole } from "../middleware/require-role.js";
import { getAdminOverview } from "../services/admin-dashboard.service.js";
import {
  adminTransactionListQuerySchema,
  listAdminTransactions,
} from "../services/admin-transactions.service.js";
import {
  adminBlockUserSchema,
  adminUserListQuerySchema,
  listAdminUsers,
  setAdminUserBlocked,
} from "../services/admin-users.service.js";
import {
  adminMenuListQuerySchema,
  adminMenuStatusSchema,
  approveMenuItemForAdmin,
  deleteMenuItemForAdmin,
  listAdminMenuItems,
  rejectMenuItemForAdmin,
  rejectMenuItemSchema,
  updateMenuItemStatusForAdmin,
} from "../services/menu-moderation.service.js";

export const adminRouter = Router();

adminRouter.use(requireAuth, requireRole("admin"));

adminRouter.get(
  "/overview",
  async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(await getAdminOverview());
    } catch (error) {
      next(error);
    }
  },
);

adminRouter.get(
  "/users",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = adminUserListQuerySchema.parse(req.query);
      res.status(200).json(await listAdminUsers(query));
    } catch (error) {
      next(error);
    }
  },
);

adminRouter.patch(
  "/users/:id/block",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = adminBlockUserSchema.parse(req.body);
      res.status(200).json({
        user: await setAdminUserBlocked(String(req.params.id), req.user!.id, input.isBlocked),
      });
    } catch (error) {
      next(error);
    }
  },
);

adminRouter.get(
  "/menu",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = adminMenuListQuerySchema.parse(req.query);
      res.status(200).json(await listAdminMenuItems(query));
    } catch (error) {
      next(error);
    }
  },
);

adminRouter.patch(
  "/menu/:id/approve",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json({
        item: await approveMenuItemForAdmin(String(req.params.id), req.user!.id),
      });
    } catch (error) {
      next(error);
    }
  },
);

adminRouter.patch(
  "/menu/:id/reject",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = rejectMenuItemSchema.parse(req.body);
      res.status(200).json({
        item: await rejectMenuItemForAdmin(String(req.params.id), req.user!.id, input),
      });
    } catch (error) {
      next(error);
    }
  },
);

adminRouter.patch(
  "/menu/:id/status",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = adminMenuStatusSchema.parse(req.body);
      res.status(200).json({
        item: await updateMenuItemStatusForAdmin(String(req.params.id), req.user!.id, input),
      });
    } catch (error) {
      next(error);
    }
  },
);

adminRouter.delete(
  "/menu/:id",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await deleteMenuItemForAdmin(String(req.params.id), req.user!.id);
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  },
);

adminRouter.get(
  "/transactions",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = adminTransactionListQuerySchema.parse(req.query);
      res.status(200).json(await listAdminTransactions(query));
    } catch (error) {
      next(error);
    }
  },
);
