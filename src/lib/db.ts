import mongoose from "mongoose";
import type { Db, MongoClient } from "mongodb";
import { env } from "../config/env.js";

let connected = false;

export async function connectDatabase(uri: string = env.MONGODB_URI): Promise<void> {
  if (connected) return;

  mongoose.set("strictQuery", true);
  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 10_000,
  });
  connected = true;
}

export async function disconnectDatabase(): Promise<void> {
  if (!connected) return;
  await mongoose.disconnect();
  connected = false;
}

export function getMongo(): { client: MongoClient; db: Db } {
  const db = mongoose.connection.db;
  const client = mongoose.connection.getClient();
  if (!db || !client) {
    throw new Error("MongoDB is not connected. Call connectDatabase() first.");
  }
  return { db, client };
}

export function databaseReady(): boolean {
  return mongoose.connection.readyState === 1;
}
