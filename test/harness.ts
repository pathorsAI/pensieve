/**
 * Endpoint test harness: a real Postgres (PGlite, in-process, with pg_trgm so
 * search runs its real SQL) behind @/lib/db, and a fake session behind
 * @/lib/auth so route handlers can be called directly as any user.
 *
 * Import this before anything under app/ or lib/ that touches the database —
 * the mocks must be registered before those modules load.
 */
// @ts-ignore Bun exposes this module at runtime; the app intentionally does not ship Bun's ambient types.
import { mock } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../lib/schema";

const client = new PGlite({ extensions: { pg_trgm } });
await client.exec("create extension if not exists pg_trgm");
export const db = drizzle(client, { schema });

// The DDL drizzle-kit would push for lib/schema.ts, generated from the schema
// itself so tests can never drift from it.
const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api");
for (const stmt of await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema as never))) {
  await client.exec(stmt);
}

type TestUser = { id: string; name: string; email: string; emailVerified?: boolean };
let currentUser: TestUser | null = null;
/** Every following request is made as this user (null = signed out). */
export function signInAs(u: TestUser | null) { currentUser = u; }

mock.module("@/lib/db", () => ({ db }));
mock.module("@/lib/auth", () => ({
  auth: { api: { getSession: async () => (currentUser ? { user: currentUser, session: {} } : null) } },
}));
mock.module("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
