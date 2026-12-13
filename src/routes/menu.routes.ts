import { Router, type NextFunction, type Request, type Response } from "express";
import { requireAuth } from "../middleware/require-auth.js";
import {
  getPublicMenuItem,
  listPublicMenu,
  menuListQuerySchema,
} from "../services/menu.service.js";

export const menuRouter = Router();

menuRouter.get(
  "/",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = menuListQuerySchema.parse(req.query);
      res.status(200).json(await listPublicMenu(query));
    } catch (error) {
      next(error);
    }
  },
);

menuRouter.get(
  "/:id",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json({ item: await getPublicMenuItem(String(req.params.id)) });
    } catch (error) {
      next(error);
    }
  },
);
