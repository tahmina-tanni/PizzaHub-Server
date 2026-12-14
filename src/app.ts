import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { toNodeHandler } from "better-auth/node";
import { env } from "./config/env.js";
import { getAuth } from "./lib/auth.js";
import { databaseReady } from "./lib/db.js";
import { errorHandler, notFoundHandler } from "./middleware/error-handler.js";
import { requireAuth } from "./middleware/require-auth.js";
import { adminRouter } from "./routes/admin.routes.js";
import { menuRouter } from "./routes/menu.routes.js";
import { orderRouter } from "./routes/orders.routes.js";
import { profileRouter } from "./routes/profile.routes.js";
import { vendorRouter } from "./routes/vendor.routes.js";
import { webhookRouter } from "./routes/webhook.routes.js";

type NodeHandler = ReturnType<typeof toNodeHandler>;

let nodeHandler: NodeHandler | null = null;

function getNodeHandler(): NodeHandler {
  if (!nodeHandler) {
    nodeHandler = toNodeHandler(getAuth());
  }
  return nodeHandler;
}

export function createApp(): express.Express {
  const app = express();

  app.set("trust proxy", 1);
  app.disable("x-powered-by");

  app.use(helmet());

  const allowedOrigins = new Set(env.trustedOrigins);
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.has(origin)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: true,
    }),
  );

  app.use(
    "/api",
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 300,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      skip: () => env.isTest,
    }),
  );

  // Better Auth and Stripe webhooks both need untouched request streams, so
  // both are mounted before express.json().
  app.all("/api/auth/*splat", (req: Request, res: Response, next: NextFunction) => {
    void getNodeHandler()(req, res).catch(next);
  });
  app.use("/api/webhooks", webhookRouter);

  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({
      status: "ok",
      service: "pizzahub-server",
      database: databaseReady() ? "connected" : "disconnected",
    });
  });

  app.get("/api/me", requireAuth, (req: Request, res: Response) => {
    res.status(200).json({ user: req.user });
  });

  app.use("/api/menu", menuRouter);
  app.use("/api/orders", orderRouter);
  app.use("/api/profile", profileRouter);
  app.use("/api/vendor", vendorRouter);
  app.use("/api/admin", adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
