import { MongoMemoryReplSet } from "mongodb-memory-server";
import mongoose from "mongoose";
import { connectDatabase, disconnectDatabase, getMongo } from "../../src/lib/db.js";
import { getAuth } from "../../src/lib/auth.js";
import { MenuItemModel } from "../../src/models/menu-item.model.js";
import { OrderModel } from "../../src/models/order.model.js";
import { TransactionModel } from "../../src/models/transaction.model.js";

let replSet: MongoMemoryReplSet | null = null;

export async function startTestDatabase(): Promise<string> {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });

  const uri = replSet.getUri();
  await connectDatabase(uri);
  await Promise.all([MenuItemModel.init(), OrderModel.init(), TransactionModel.init()]);
  // Initialize Better Auth once during test setup and let its background
  // ensureFieldIndex calls settle before tests open MongoDB transactions.
  getAuth();
  await new Promise((resolve) => setTimeout(resolve, 250));
  return uri;
}

export async function clearTestDatabase(): Promise<void> {
  const { db } = getMongo();
  const collections = await db.collections();
  await Promise.all(collections.map((collection) => collection.deleteMany({})));
}

/**
 * Clears only PizzaHub business data. Better Auth's identity, session, and JWT
 * signing-key collections must survive between tests in the same file, otherwise
 * tokens issued before a reset can no longer be verified.
 */
export async function clearBusinessData(): Promise<void> {
  await Promise.all([
    MenuItemModel.deleteMany({}),
    OrderModel.deleteMany({}),
    TransactionModel.deleteMany({}),
  ]);
}

export async function stopTestDatabase(): Promise<void> {
  await mongoose.connection.dropDatabase();
  await disconnectDatabase();
  if (replSet) {
    await replSet.stop();
    replSet = null;
  }
}
