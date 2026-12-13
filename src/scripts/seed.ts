import "dotenv/config";
import { z } from "zod";
import { env } from "../config/env.js";
import { getAuth } from "../lib/auth.js";
import { connectDatabase, disconnectDatabase } from "../lib/db.js";
import { UserModel } from "../models/user.model.js";

const seedSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  name: z.string().min(2).max(80),
});

const PLACEHOLDER_PASSWORDS = new Set([
  "change-me",
  "changeme",
  "password",
  "password123",
  "Admin@12345",
]);

async function main(): Promise<void> {
  const parsed = seedSchema.safeParse({
    email: env.ADMIN_EMAIL,
    password: env.ADMIN_PASSWORD,
    name: env.ADMIN_NAME ?? "PizzaHub Admin",
  });

  if (!parsed.success) {
    throw new Error(
      "Admin seed requires ADMIN_EMAIL, ADMIN_PASSWORD (8+ chars), and optional ADMIN_NAME in the server environment.",
    );
  }

  if (env.isProduction && PLACEHOLDER_PASSWORDS.has(parsed.data.password)) {
    throw new Error("Refusing to seed a production admin with a placeholder password.");
  }

  await connectDatabase();

  try {
    const existing = await UserModel.findOne({ email: parsed.data.email }).lean();
    let userId = existing?._id ? String(existing._id) : null;

    if (!userId) {
      const signUp = await getAuth().api.signUpEmail({
        body: {
          email: parsed.data.email,
          password: parsed.data.password,
          name: parsed.data.name,
        },
      });
      userId = signUp.user.id;
      console.log(`Created Better Auth admin user ${parsed.data.email}`);
    } else {
      console.log(`Admin user ${parsed.data.email} already exists; updating role and flags.`);
    }

    await UserModel.updateOne(
      { _id: userId },
      {
        $set: {
          role: "admin",
          isBlocked: false,
          emailVerified: true,
          businessName: null,
          location: null,
          subscriptionPlan: "free",
          subscriptionExpiresAt: null,
        },
      },
    );

    console.log("Admin seed complete.");
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error) => {
  console.error("Admin seed failed", error);
  process.exit(1);
});
