import express, { Router, type NextFunction, type Request, type Response } from "express";
import { MAX_IMAGE_BYTES } from "../config/constants.js";
import { env } from "../config/env.js";
import { requireAuth } from "../middleware/require-auth.js";
import { requireRole } from "../middleware/require-role.js";
import { uploadMenuImage } from "../services/media.service.js";
import { getVendorOverview } from "../services/vendor-dashboard.service.js";
import {
  createVendorMenuItem,
  createVendorMenuItemSchema,
  deleteVendorMenuItem,
  getVendorMenuItem,
  listVendorMenu,
  setVendorMenuItemAvailability,
  updateVendorMenuItem,
  updateVendorMenuItemSchema,
  vendorAvailabilitySchema,
  vendorMenuListQuerySchema,
} from "../services/vendor-menu.service.js";
import {
  decideVendorOrder,
  getVendorOrder,
  listVendorOrders,
  vendorOrderDecisionSchema,
  vendorOrderListQuerySchema,
} from "../services/vendor-order.service.js";
import {
  getVendorProfile,
  updateVendorProfile,
  updateVendorProfileSchema,
} from "../services/vendor-profile.service.js";
import {
  cancelPendingCheckoutSchema,
  cancelPendingCheckoutSession,
  createVendorCheckoutSession,
  getVendorSubscriptionDetails,
} from "../services/subscription.service.js";

export const vendorRouter = Router();

vendorRouter.use(requireAuth, requireRole("vendor"));

vendorRouter.get(
  "/overview",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(await getVendorOverview(req.user!.id));
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.get(
  "/profile",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json({ profile: await getVendorProfile(req.user!.id) });
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.patch(
  "/profile",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = updateVendorProfileSchema.parse(req.body);
      res.status(200).json({
        profile: await updateVendorProfile(req.user!.id, input),
      });
    } catch (error) {
      next(error);
    }
  },
);

/**
 * Raw binary upload. `type: () => true` lets the service decide the MIME type
 * so unsupported files get a precise 415 instead of an empty body. The body
 * limit hands oversized payloads to the global error handler as 413.
 */
vendorRouter.post(
  "/uploads",
  express.raw({ type: () => true, limit: MAX_IMAGE_BYTES }),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const header = req.headers["content-type"];
      const mimeType = Array.isArray(header) ? header[0] : header;
      const image = await uploadMenuImage({
        buffer: Buffer.isBuffer(req.body) ? req.body : undefined,
        mimeType,
        apiKey: env.IMGBB_API_KEY,
      });
      res.status(201).json({ image });
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.get(
  "/menu",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = vendorMenuListQuerySchema.parse(req.query);
      res.status(200).json(await listVendorMenu(req.user!.id, query));
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.post(
  "/menu",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = createVendorMenuItemSchema.parse(req.body);
      res.status(201).json({
        item: await createVendorMenuItem(req.user!.id, input),
      });
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.get(
  "/menu/:id",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json({
        item: await getVendorMenuItem(req.user!.id, String(req.params.id)),
      });
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.patch(
  "/menu/:id",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = updateVendorMenuItemSchema.parse(req.body);
      res.status(200).json({
        item: await updateVendorMenuItem(req.user!.id, String(req.params.id), input),
      });
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.patch(
  "/menu/:id/availability",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = vendorAvailabilitySchema.parse(req.body);
      res.status(200).json({
        item: await setVendorMenuItemAvailability(
          req.user!.id,
          String(req.params.id),
          input.isAvailable,
        ),
      });
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.delete(
  "/menu/:id",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      await deleteVendorMenuItem(req.user!.id, String(req.params.id));
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.get(
  "/orders",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const query = vendorOrderListQuerySchema.parse(req.query);
      res.status(200).json(await listVendorOrders(req.user!.id, query));
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.get(
  "/orders/:id",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json({
        order: await getVendorOrder(req.user!.id, String(req.params.id)),
      });
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.patch(
  "/orders/:id/status",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = vendorOrderDecisionSchema.parse(req.body);
      res.status(200).json({
        order: await decideVendorOrder(req.user!.id, String(req.params.id), input.status),
      });
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.get(
  "/subscription",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(200).json(await getVendorSubscriptionDetails(req.user!.id));
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.post(
  "/subscription/checkout",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      res.status(201).json(await createVendorCheckoutSession(req.user!.id));
    } catch (error) {
      next(error);
    }
  },
);

vendorRouter.post(
  "/subscription/checkout/cancel",
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const input = cancelPendingCheckoutSchema.parse(req.body);
      res.status(200).json(await cancelPendingCheckoutSession(req.user!.id, input.sessionId));
    } catch (error) {
      next(error);
    }
  },
);
