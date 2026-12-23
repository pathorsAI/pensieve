# Pensieve

**A document centre your team keeps in git, and your AI plugs straight into.**
Push HTML documents to a repo; Pensieve serves them as a browsable workspace
with full-text search and a link graph, and exposes that same workspace over
MCP so Claude Code, Claude.ai, ChatGPT and anything else that speaks MCP can
read it directly.

Git stays the source of truth, and sync is one-way — Pensieve never writes back.
Documents change through the same pull requests as your code, and history is
`git log`. Nothing lands in a proprietary store: if Pensieve went away tomorrow
you would still have every document as a file you can grep.

Why HTML rather than markdown? Because documents deserve layout. Each page is a
self-contained `.html` file — your styles, your components, no build step. AI
writes it fast and browsers render it exactly. (`.md` is accepted too, and
rendered on sync.)

## How it works

- **Workspaces** — sign in with Google and you get a personal workspace. Create
  an organization, invite people, and everyone in it browses the same documents.
- **Documents** — plain `.html` files. `<title>` is the node label; optional
  `<meta name="date">` and `<meta name="tags">` drive sorting and search. CSS,
  JS and images sync alongside the documents, so relative references just work.
- **Sync** — install the Pensieve GitHub App on a repo and add sync sources
  (repo / branch / folder, each with its own mount prefix, several per
  workspace). Before a repo can be mounted it must name the workspace in a
  `.pensieve` file on its default branch (settings shows the exact line), so
  nobody can mount a repo they cannot commit to. Pushes sync via webhook; anything deleted upstream is pruned.
- **Graph** — links between documents become edges — root-relative and relative
  hrefs both resolve — and every rendered page gets its backlinks at the
  bottom. Nothing is stored: the graph is derived from links at read time.
- **Search** — ⌘K anywhere in the app. Full text over title, body and tags,
  Postgres-native: a weighted `tsvector` ranked with `ts_rank_cd`, plus
  `pg_trgm` for substrings and Chinese.

## Connect your AI

Pensieve is a remote MCP server at `/mcp`.

```bash
claude mcp add --transport http pensieve https://pensieve.pathors.com/mcp
```

In Claude.ai, add the same URL as a custom connector. Either way you sign in with
Google and approve a consent screen — OAuth 2.1, so the model sees exactly the
workspaces you are a member of and nothing else.

Reading: `list_workspaces`, `search_documents`, `read_document`,
`list_documents`, `related_documents`. The last returns outgoing links and
backlinks, so a model can walk the graph instead of only grepping it. Every
result carries the document's canonical URL, so the answer cites a link a human
can open.

Sharing: `share_document`, `list_shares`, `revoke_share` — the same public links
as the Share button, with the same rules (lib/share.ts), so an agent can hand a
client a URL without anyone clicking through the app.

## Stack

Next.js (App Router) · [better-auth](https://better-auth.com) (Google,
organizations, MCP) · Drizzle + Postgres (Neon) · deployed to Cloudflare Workers
via OpenNext. No queue, no cache layer, no vector DB — documents are rows.

## Self-hosting

```bash
bun install
cp .dev.vars.example .dev.vars   # fill in DB + Google OAuth
bun run db:push                  # create tables
bun run dev
```

`bun test` includes a real-browser check of document isolation. It uses the
installed Chrome (or `CHROME_PATH`) and is skipped, with a warning, without one.

Production schema changes live in `migrations/` and are applied before the
matching application version is deployed. The files are intentionally plain,
idempotent SQL because existing installations predate a migration journal.

Deploy: `bun run deploy` (wrangler; set the same vars as secrets), or connect
the repo to Cloudflare Workers Builds. Google OAuth redirect URI:
`<base-url>/api/auth/callback/google`.

For GitHub sync, register a GitHub App (permissions: **Contents read-only**;
webhook → `<base-url>/api/github/webhook`, push events), convert its key to
PKCS#8 (`openssl pkcs8 -topk8 -nocrypt -in app.pem`) and set
`GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` / `GITHUB_APP_WEBHOOK_SECRET`.

## Trust model

Workspaces do not have to trust each other. A document is author-written HTML
and its scripts do run, but never on the app's origin: `/o/<slug>/d/<path>` is a
host page, and the document itself loads from `SHARE_HOST` into a sandboxed frame
with an opaque origin (`lib/doc-frame.ts`). It has no session, cannot read an API
response, and cannot reach into another document. Always set `SHARE_HOST` in
production; without it only the sandbox is left.

What that means for authors: `localStorage` works but is a stand-in kept per
workspace, `document.cookie` and IndexedDB are unavailable, and players nested in
an `<iframe>` inherit the sandbox, so each gets an "open in a new tab" link.
A document can carry only what everyone who may read it may read: a team document
does not show images from a private folder, nor name private documents in its
backlinks, even to people on that folder's list.

The MCP server is bound to the same membership — a connected model reads what
the user who connected it can read. The only thing it can change is share links,
under exactly the rules the Share button follows; documents stay read-only.

Private folders (workspace settings → Private folders) narrow a path prefix
such as `/core` to a named list of members, across the document view, assets,
search, the graph and backlinks, MCP and share links. That only governs what
Pensieve serves: sync private material from its own **private** GitHub repo
mounted at that prefix (a workspace can have several sync sources), or anyone
who can read the main docs repo on GitHub reads it there instead.

MIT © Pathors
