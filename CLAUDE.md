# Tote - Development Guide

## Product Principles

**Read [PRODUCT.md](./PRODUCT.md) first.** It defines our core values (privacy, speed, bundle size) and guides all technical decisions.

## Tech Stack

- **Neon (Postgres)** - Primary database via Drizzle ORM
- **Clerk** - Authentication
- **Ably** - Realtime push (Postgres outbox → Ably channels → TanStack Query invalidation)
- **TanStack Query** - Server state, `staleTime: 30s`
- **Next.js 16** - App Router, React 19
- **TypeScript** - Strict mode

All collection data lives in Postgres. Jazz (the former local-first sync layer) has been
removed from the app entirely — there is no `jazz-tools` dependency, no Jazz provider, and no
classic/Neon split. See [Jazz Removal](#jazz-removal) below.

## Project Structure

```
src/
  app/           # Next.js App Router pages and API routes
  components/    # React components
  db/            # Drizzle schema and migrations
  hooks/         # Custom hooks (useCollectionRealtime, etc.)
  lib/           # Business logic (collections/repository.ts, publishedCollectionsDb.ts, formatPrice.ts, etc.)
chrome-extension/
  src/           # Extension source (popup, content scripts, extractors)
  CLAUDE.md      # Extension-specific dev guide
mobile-app/      # React Native / Expo iOS app
docs/
  PLATFORM_METADATA_PATTERNS.md  # Extraction patterns reference
```

## Key Files

- `src/db/schema.ts` - Drizzle schema (collections, collection_nodes, collection_members, …)
- `src/lib/collections/repository.ts` - All collection read/write operations
- `src/lib/publishedCollectionsDb.ts` - Public collection queries (published/shared)
- `src/lib/formatPrice.ts` - Shared price formatter; use everywhere prices are displayed
- `src/app/providers.tsx` - Clerk + TanStack Query provider setup
- `src/lib/collections/importRepository.ts` - Builds a Postgres collection from an `ImportPayload` (used by `/import` and `/curate`)
- `src/hooks/useCollectionRealtime.ts` - Ably subscription hook
- `chrome-extension/src/lib/extractors/` - Metadata extraction logic

## Realtime Architecture

After a mutation commits, the server publishes change notifications straight to Ably's REST API via `publishRealtimeEvents()` (`src/lib/collections/realtimePublish.ts`). Clients subscribe via `useCollectionRealtime` and call `queryClient.invalidateQueries` on any message — they ignore message names and payloads.

- `user:<id>:collections` — collection list changes
- `collection:<id>` — individual collection changes

Rules for new mutations:
- Publish only **after commit**. Single-statement writes in `repository.ts` return their channels via a `realtime_events` CTE; transactional writes (`copyRepository`, `publicationRepository`) push into an `events` array and the wrapper publishes once `transaction()` resolves.
- Publishing is best-effort: failures are logged, never thrown, because the write already succeeded.
- Never hold a long-lived Postgres connection (`LISTEN`, polling) for realtime — it keeps Neon compute from scaling to zero. The old `ably_outbox` + Ably Postgres connector path did exactly that (141 compute-hours in Nov 2026) and was removed; its tables were dropped in `018_drop_ably_outbox.sql`.

Token auth: clients fetch scoped subscribe-only tokens from `/api/v2/realtime/token` using `ABLY_ROOT_KEY` (server-only, never `NEXT_PUBLIC_*`).

## Commands and Agent Tools

Collection and item writes are defined once in `src/lib/commands/` and shared by the UI,
the `/api/v2` routes and agent tools. Add new operations there rather than writing
`useMutation` or route boilerplate inline.

- `command.ts` / `http.ts` — server: a command (name, agent-readable description,
  readOnly/destructive hints, schemas, `run`) and `commandRoute()`, which handles auth,
  validation and result → HTTP status for `/api/v2` routes.
- `<domain>/server.ts` — the command definitions: collections, items, team, publications.
  Every `/api/v2` route for these is a one-line `commandRoute()`; commands can declare
  extra failure statuses or override one's HTTP mapping via `failures`.
- `<domain>/cache.ts` — pure optimistic cache updates (unit tested).
- `<domain>/mutations.ts` — TanStack mutation options; `hooks.ts` wraps them for React,
  and WebMCP tools run the same options through `MutationObserver`.
- `src/lib/webmcp/` — WebMCP site tools, registered by `WebMcpTools` in `(app)/layout.tsx`
  only when the browser exposes `document.modelContext`. Keep the catalog small and every
  tool's `annotations` set (some agents reject tools without them). Published pages
  register their own read-only tools (`SharedCollectionTools`, `sharedCollection.ts`).
- `src/lib/agentTools/` — the shared agent tool catalog (names, descriptions, schemas, hints)
  plus pure helpers; WebMCP and the remote MCP server both build from it.
- `src/app/mcp/route.ts` + `src/lib/mcp/` — the remote MCP server (Streamable HTTP, Clerk
  OAuth via `@clerk/mcp-tools`). Tools run server commands as the token's user. Needs the
  endpoint registered in Clerk (Agents → MCP servers). `MCP_RESOURCE_URL` overrides the
  URL locally; `MCP_WRITE_SCOPE` makes writes need a separately approved scope.
- Manual test plan: [docs/AGENT_TOOLS_TESTING.md](./docs/AGENT_TOOLS_TESTING.md).

## Extraction Logic — One Source, Released Without an App Update

There is one extractor: `chrome-extension/src/lib/extractors/` (TypeScript). The extension
runs it as a content script. Everything else runs a compiled copy of
`chrome-extension/src/lib/extractors/webview.ts`, built by
`chrome-extension/scripts/webview-extractor.mjs`:

- **iOS app** — injects it into a hidden WebView. Extraction runs on the device; only the
  script is downloaded. `mobile-app/src/lib/extractor.ts` fetches
  `https://tote.tools/extractor/v2.json` (served from `public/extractor/`; 1.3.x apps fetch `v1.json`) on launch
  and on foreground (at most every 6h), and runs it only if its Ed25519 signature verifies
  against `mobile-app/src/lib/extractorPublicKey.ts` and it is newer than what it has.
  Otherwise it uses the copy bundled in the app (`extractorBundle.generated.ts`).
- **Cloudflare worker** (`workers/extractor`) — runs the bundled copy under `page.evaluate()`.
  Deployed separately with `wrangler deploy`.

**After changing extraction logic**, in `chrome-extension/`:

1. `pnpm test:run` — `mobileParity.test.ts` runs the compiled script against the retailer fixtures.
2. `pnpm extractor:release` — rebuilds, bumps the version and signs. Needs the private key at
   `~/.config/tote/extractor-signing-key.pem` (or `$TOTE_EXTRACTOR_SIGNING_KEY`); it is not in the repo.
3. Commit both generated files and push to `main`. Apps pick the new script up on their next
   launch; no App Store release. `webviewArtifact.test.ts` fails if step 2 was skipped.

One script speaks two message protocols, chosen by whether the app sets
`window.__toteExtractorProtocol` before injecting it (`webview.ts`):

- **Protocol 1** — apps before 1.4 and the Cloudflare worker. Injected on load end; posts
  exactly one `METADATA_RESULT` / `METADATA_ERROR`. These apps treat the first message as
  final, so this mode must never post anything else.
- **Protocol 2** — the current app. Injected at document start; posts `METADATA_PARTIAL`
  as title, image and price appear, then one final result.

`pnpm extractor:release` signs the same script into `v1.json` and `v2.json` (the protocol
is part of the signed bytes). A change old apps can't handle needs a new protocol: add it
to `PROTOCOLS` in `webview-extractor.mjs` and bump `PROTOCOL` in `extractor.ts`. Keep
publishing the older files until those apps are gone.

## Commands

```bash
pnpm dev          # Start Next.js dev server
pnpm build        # Production build

# Chrome extension
cd chrome-extension
pnpm dev          # Build with watch
pnpm test         # Run extraction tests
pnpm build        # Production build
pnpm build:zip    # Build + zip for Chrome Web Store submission
```

## Deployments

**Pushing to `main` deploys to production automatically.** The Vercel Git
integration is connected — you do not need to run `vercel deploy`, and doing so
duplicates the deploy. Verify a release by fetching a string you just changed
(e.g. `curl -s https://tote.tools/privacy | grep "Effective"`) rather than by
reading the deployment list, which is easy to misread: git-triggered deploys
show the linked GitHub account as the "username", exactly like CLI deploys, so
that column does **not** tell you how a deploy was triggered.

**The local env is production.** `.env.local` (from `vercel env pull`) holds the
production values: the Neon `NEON_DB_*` URLs are the live database and the Clerk
keys are the live instance (`clerk.tote.tools`, `pk_live_` / `sk_live_`). There is
no separate dev database or dev Clerk instance. So `pnpm dev`, `psql`, scripts, and
the Clerk API all read and write **real user data** — treat every write (inserts,
Clerk mutations, `seedUsersAction`, merges) as a production change, and prefer
read-only queries when debugging support tickets. Never paste the secrets into chat
or commit the file.

Other things worth knowing before you touch a deploy:

- **`pnpm build` runs migrations first** — it is `node src/db/runner.ts && next build`.
  A build failure may be a DB/env problem, not a compile problem. Read the log
  before assuming the code is broken.
- **Preview deploys cannot build.** All `NEON_DB_*` vars are scoped to
  Production + Development only, so `src/db/runner.ts` throws
  `NEON_DB_POSTGRES_URL_NON_POOLING or NEON_DB_POSTGRES_URL is required` before
  `next build` runs. Add those vars to the Preview environment if you want
  working previews.
- **`vercel deploy` from the CLI needs `.vercelignore`.** It uploads the working
  directory, and `mobile-app/` (~3.8G) plus `ios/` (~1G) blow past the 10mb
  request limit. The git path is unaffected.
- **`tsc --noEmit` at the repo root checks nothing** — the root tsconfig is
  `"files": []` with project references. The real typecheck is `next build`
  (`tsc -b` works but surfaces many pre-existing errors).

## Curator Dev UI

The dev-only collection curator lives at `/dev/curate`.

- Workflow background: [docs/CURATOR_WORKFLOW.md](./docs/CURATOR_WORKFLOW.md)
- Prompt patterns & best practices: [docs/PROMPT_PATTERNS.md](./docs/PROMPT_PATTERNS.md)
- Inngest Realtime React hooks reference: [https://www.inngest.com/docs-markdown/features/realtime/react-hooks](https://www.inngest.com/docs-markdown/features/realtime/react-hooks)

## Guidelines

1. **Privacy first** - No analytics, tracking, or data collection
2. **Bundle size matters** - Avoid adding dependencies; justify new ones
3. **Keep it simple** - Prefer boring solutions over clever ones
4. **Surface errors, don't swallow them** - Show the user what went wrong and offer a retry. Empty `catch {}` blocks that hide failures are not acceptable; at minimum show an Alert or an error state with a retry action.

## Error Boundaries

- `src/components/ErrorBoundary/ErrorBoundary.tsx` — base class component; use directly when you need a custom fallback
- `src/components/Main/Main.tsx` — drop-in replacement for `<main>` that wraps its children in an `ErrorBoundary`; accepts `className` and `fallbackMessage` props
- All authenticated-app pages use `<Main>` instead of `<main>`; the `(app)/layout.tsx` also wraps children in a top-level `ErrorBoundary` as a last resort
- Fallbacks show a "Refresh page" button (`window.location.reload()`) so users aren't stuck

## Route Groups

- `(app)/` — authenticated routes; layout wraps in `Providers` (ClerkProvider + Jazz)
- `(public)/` — public routes; layout wraps in ClerkProvider only
- Root layout is bare (html/body only, no providers)

## Jazz Removal

Jazz is gone. All reads and writes go through Postgres via `src/lib/collections/repository.ts`
and the `/api/v2/` routes. Removed in full: the `jazz-tools` dependency, `src/schema.ts`
(Jazz CoValues), `JazzReactProviderWithClerk`, the Classic collection pages, and the
`account_data_sources` gating that used to route accounts between Classic and Neon.

Accounts that only ever had Jazz data now see an ordinary empty account — their Jazz data is
not referenced anywhere in the app and there is no migration path back.

One deliberate leftover, invisible to users:

- **`legacy_jazz_id` / `source_jazz_id` / `jazz_published_id` columns — still load-bearing, do
  not drop.** 59 of 65 collections carry a `legacy_jazz_id`, and `publicationRepository`
  matches an existing publication by _either_ `source_collection_id` _or_ `source_jazz_id`.
  Dropping these would make re-publishing a migrated collection create a duplicate publication
  instead of updating the existing one. The names are historical; the data is live.

The `account_data_sources` / `account_collection_migrations` cutover-tracking tables were
dropped in `019_drop_account_migration_tables.sql`.

## UI Conventions

- **Use "Add" not "Create"** — Button labels should say "Add Collection", "Add Link", etc. (not "Create" or "New")
- **Prices** — always use `formatPrice()` from `src/lib/formatPrice.ts`; never format inline
- **Preview images** — cap at 3 per collection card across all surfaces
