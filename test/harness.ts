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
import { AsyncLocalStorage } from "node:async_hooks";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../lib/schema";

// The two origins of production, on names a browser resolves to this machine.
// Read at import time by lib/share.ts and middleware.ts, so set before either loads.
process.env.SHARE_HOST = "share.pensieve.localhost";
process.env.BETTER_AUTH_URL ??= "http://pensieve.localhost:3000";
process.env.BETTER_AUTH_SECRET ??= "test-secret";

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
  auth: { api: { getSession: async () => { const user = sessionUser(); return user ? { user, session: {} } : null; } } },
}));
mock.module("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

// For tests driven by a real browser: inside withCookies the session comes from
// the request's own cookie, so what the browser chose to send is what counts.
const request = new AsyncLocalStorage<{ headers: Headers; users: TestUser[] }>();
export function withCookies<T>(headers: Headers, users: TestUser[], fn: () => T): T {
  return request.run({ headers, users }, fn);
}
function sessionUser(): TestUser | null {
  const r = request.getStore();
  if (!r) return currentUser;
  const id = /(?:^|;\s*)session=([^;]+)/.exec(r.headers.get("cookie") ?? "")?.[1];
  return r.users.find((u) => u.id === id) ?? null;
}
