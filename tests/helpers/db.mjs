import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import "./loadEnv.mjs";

const serverEnvFile = new URL("../../server/.env", import.meta.url);
let dbPromise;

export function readServerEnv() {
  return existsSync(serverEnvFile) ? parseEnv(readFileSync(serverEnvFile, "utf8")) : {};
}

export function getDb() {
  process.env.DATABASE_URL ||= readServerEnv().DATABASE_URL ?? "";
  if (!process.env.DATABASE_URL) {
    throw new Error("Set DATABASE_URL to the API's dev database or configure it in server/.env.");
  }

  dbPromise ??= import("../../server/src/config/prisma.js").then(({ default: db }) => db);
  return dbPromise;
}

export async function seedResetToken(email, { expiresInMs = 60_000 } = {}) {
  if (typeof email !== "string" || !email.startsWith("qa-auto-")) {
    throw new Error("Password reset fixtures require a qa-auto- email.");
  }

  const db = await getDb();
  const token = randomBytes(32).toString("hex");
  await db.user.update({
    where: { email },
    data: {
      passwordResetToken: createHash("sha256").update(token).digest("hex"),
      passwordResetExpires: new Date(Date.now() + expiresInMs),
    },
  });
  return token;
}

export async function disconnectDb() {
  if (dbPromise) await (await dbPromise).$disconnect();
}
