import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/require-auth.js";
import { requireRole } from "../middleware/require-role.js";
import {
  cancelCustomerOrder,
  createOrder,
  createOrderSchema,
  getCustomerOrder,
  listCustomerOrders,
} from "../services/order.service.js";

const orderListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const orderRouter = Router();

orderRouter.use(requireAuth, requireRole("customer"));

orderRouter.post(
  "/",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = createOrderSchema.parse(req.body);
      const order = await createOrder(req.user!.id, input);
      res.status(201).json({ order });
    } catch (error) {
      next(error);
    }
  },
);

orderRouter.get(
  "/",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = orderListQuerySchema.parse(req.query);
      res.status(200).json(await listCustomerOrders(req.user!.id, query));
    } catch (error) {
      next(error);
    }
  },
);

orderRouter.get(
  "/:id",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json({ order: await getCustomerOrder(req.user!.id, String(req.params.id)) });
    } catch (error) {
      next(error);
    }
  },
);

orderRouter.patch(
  "/:id/cancel",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res
        .status(200)
        .json({ order: await cancelCustomerOrder(req.user!.id, String(req.params.id)) });
    } catch (error) {
      next(error);
    }
  },
);
