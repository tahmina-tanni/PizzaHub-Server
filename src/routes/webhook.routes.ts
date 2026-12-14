import express, { Router, type NextFunction, type Request, type Response } from "express";
import { handleStripeWebhook } from "../services/webhook.service.js";

export const webhookRouter = Router();

/**
 * Stripe webhook verification requires the untouched raw request body bytes,
 * so this route is mounted before `express.json()` in `app.ts`.
 */
webhookRouter.post(
  "/stripe",
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const result = await handleStripeWebhook(req.body, req.headers["stripe-signature"]);
      res.status(200).json(result);
    } catch (error) {
      next(error);
    }
  },
);
