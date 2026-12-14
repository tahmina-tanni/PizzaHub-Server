import { createApp } from "../dist/app.js";
import { connectDatabase } from "../dist/lib/db.js";

let app = null;

function getApp() {
  if (!app) {
    app = createApp();
  }
  return app;
}

export default async function handler(req, res) {
  await connectDatabase();
  return getApp()(req, res);
}
