-- Private folders (lib/path-access.ts). Run before deploying the matching
-- application code: every read path loads these tables, so the app errors
-- until they exist. Purely additive — with no rows, every path stays
-- team-visible exactly as before.
CREATE TABLE IF NOT EXISTS "path_access" (
  "id" text PRIMARY KEY NOT NULL,
  "organization_id" text NOT NULL REFERENCES "organization"("id") ON DELETE CASCADE,
  "path_prefix" text NOT NULL,
  "created_by" text REFERENCES "user"("id") ON DELETE SET NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "path_access_org_prefix"
  ON "path_access" ("organization_id", "path_prefix");

CREATE TABLE IF NOT EXISTS "path_access_member" (
  "path_access_id" text NOT NULL REFERENCES "path_access"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "path_access_member_pair"
  ON "path_access_member" ("path_access_id", "user_id");

CREATE INDEX IF NOT EXISTS "path_access_member_user_idx"
  ON "path_access_member" ("user_id");
