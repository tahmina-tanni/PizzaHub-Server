import type { IncomingMessage, ServerResponse } from "node:http";
import type { Express } from "express";
import { createApp } from "../src/app.js";
import { connectDatabase } from "../src/lib/db.js";

let app: Express | null = null;

function getApp(): Express {
  if (!app) {
    app = createApp();
  }
  return app;
}

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  await connectDatabase();
  const expressApp = getApp();
  expressApp(req as Parameters<Express>[0], res as Parameters<Express>[1]);
}
