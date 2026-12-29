# Hono migration plan

Goal: restructure the hand-rolled Worker into a [Hono](https://hono.dev) app so
routing and cross-cutting concerns are explicit and safe to edit (by humans and
agents), while every current security invariant is preserved byte-for-byte. Also
fix markdown handling by rendering `.md` instead of syntax-highlighting its
source.

Stays on Cloudflare Workers. No platform change, no auth-model change, no UI
framework, no new features beyond markdown rendering.

## Status (shipped)

Snippets (`/p/*`) and `bin/eriz.sh` were later removed (156ea3b and 7cd3853), so the lines below
that name them describe the code as it was then.

Done, all tests + `npm run check` green:

- Entry is a Hono app: shared middleware (method gate, `www`, `robots`), host
  dispatch to the `f.eriz.cc` file branch, then the eriz.cc routes.
- `/api` is a mounted Hono sub-app with per-method routes, `csrf` + `access`
  middleware, and explicit `405 + Allow` / `404` (Hono does not auto-405).
- `src/validate.ts` and `src/kv.ts` extracted from `api.ts`.
- `.md` files render via `marked` (`src/markdown.ts`), `?raw` for source.
- Snippet viewer keeps client-side hljs highlighting: the vendored bundles and
  `verify:vendor` stay. Server-side Shiki was tried and reverted; its javascript
  regex engine (Workers cannot init the wasm one) tokenizes slowly enough to blow
  the per-request cpu limit, so highlighting stays on the client where its cost is
  the viewer's. Line numbers are a css gutter; copy reads the code's textContent.
- `test/reserved.test.ts` enforces the reserved-name invariant structurally.

Deviations from the plan below, deliberate:

- Kept a flat `src/` (no `lib/`, `app/`, `views/`) to match the existing
  convention and avoid churning README/import paths for already-modular files.
- Left `auth.ts`, `files.ts`, `mime.ts`, `random.ts` where they are, unrenamed.
- JSX conversion NOT done. The tested `assertInlinable` inline-templating for the
  admin page and snippet viewer stays; JSX was the highest-risk, lowest-value
  step and reintroduces the exact escape surface `assertInlinable` guards.
- Markdown files render by DEFAULT with `?raw` opt-out (no test pinned raw `.md`).
- Markdown snippets at `/p/` stay highlighted source (not rendered), per request.
- Hono does not auto-405, so every route registers an explicit `405 + Allow`
  catch-all. The plan's "Hono answers with 405 automatically" below is wrong.
- Edit routes use wildcards, not `:slug`/`:name`/`:id` params, and decode the
  segment themselves (`decodedSegment` in `src/api.ts`), so a bad %-escape stays
  a 400. The plan's "`decodeSegment` ... go away" below did not happen.
- With JSX not done, the `wrangler.jsonc` Text rules stay.

## Why

The dangerous parts are hand-rolled and their correctness lives in prose, not in
structure:

- Routing is manual prefix matching in `src/index.ts` and a long if/else in
  `handleApi` (`src/api.ts`).
- The "reserved-name invariant" (README) couples write-path validators to router
  branches by hand; reads are unguarded, so a mismatch silently breaks live links.
- Assets are vendored, `assertInlinable`-checked, and spliced via a `TOKENS`
  regex, with matching `rules` in `wrangler.jsonc`.

Hono replaces the routing/dispatch and the templating with declarative routes,
middleware, and JSX, while keeping raw `Response` control (needed for R2
streaming, range requests, and per-response CSP). It is the conventional
Workers framework, so it is well represented in agent training data.

## Target layout

```
src/
  index.ts            entry: host dispatch + mount apps + global middleware
  app/
    files.ts          f.eriz.cc host: serve at root; markdown render
    api.ts            /api/* sub-app (Hono routes, per-method)
    admin.ts          /admin page
    snippet.ts        /p/* viewer + raw + download
    redirect.ts       slug lookup + portfolio fallback
  middleware/
    method.ts         non-api GET/HEAD gate (405 + Allow)
    access.ts         Access JWT backstop (wraps lib/auth)
    csrf.ts           cross-site Origin check for /api writes
  lib/
    auth.ts           verifyAccessJwt + JWKS cache      (verbatim from src/auth.ts)
    r2.ts             serveFile range/conditional/etag   (verbatim from src/files.ts)
    validate.ts       slug/file/snippet validators + caps (verbatim from src/api.ts)
    kv.ts             listKv, metadataString, byCreated   (verbatim from src/api.ts)
    mime.ts           contentType                         (verbatim)
    markdown.ts       marked render (+ optional hljs fences)  NEW
    reserved.ts       RESERVED set, shared by validators and route assertions
  views/              hono/jsx: admin page, snippet viewer, markdown page
    ...
```

## Dependencies

- add `hono`
- add `marked` (CommonMark, fixes the intraword-underscore bug that hljs's
  markdown grammar causes)
- keep the vendored `highlight.min.js` for the snippet viewer's client-side
  highlighting; `verify:vendor` stays

## Host-based routing

One Worker still serves two hostnames. Dispatch on host at the entry:

- `f.eriz.cc` -> the files app (serve at root, markdown render).
- everything else -> the main app (`/api`, `/admin`, `/f/`, `/p/`, slug, fallback).

Either mount two Hono instances chosen by `c.req.header('host')` in `index.ts`,
or use Hono's host-aware `getPath` recipe. `/robots.txt` and the `www.` redirect
must be handled before host dispatch so `robots.txt` still shadows a file of
that name on `f.eriz.cc` (current precedence).

## Route precedence (preserve exactly)

Order, most specific to catch-all:

1. method gate (non-api: GET/HEAD only) - global middleware
2. `www.` host -> 301 to apex
3. `/robots.txt`
4. host `f.eriz.cc` -> serve file at root (validate key, then R2)
5. `/api/*`
6. `/admin`
7. `/f/*` -> 301 to `https://f.eriz.cc/...`
8. `/p/*` -> snippet
9. `/:slug` -> KV lookup, 302 to target
10. fallback -> 302 to portfolio

Register the `/:slug` catch-all LAST so every static route wins over it. This is
the same ordered dispatch as today, now expressed as route registration order.

## Reserved-name invariant, made structural

Today `slugError` reserves single-char names, dotted names, and
`RESERVED = {api, admin}`, and the router claims those prefixes; reads are
unguarded. Keep that, but make the coupling checkable:

- put `RESERVED` in `lib/reserved.ts`, imported by both the validator and the
  main app.
- add a test asserting every static top-level route prefix registered on the
  main app is reserved by `slugError` (single-char, dotted, or in `RESERVED`).
  This turns the prose invariant into a failing test if someone adds a route
  without reserving its prefix.

## What moves verbatim (logic unchanged, imports only)

- `src/auth.ts` -> `lib/auth.ts`. Pure; RS256 pin, aud/iss/exp/nbf/iat + skew,
  JWKS cache + refetch cooldown, `AccessUnavailableError`. No changes.
- `serveFile` + `setSandboxHeaders` + `conditionalStatus` + `etagMatches` from
  `src/files.ts` -> `lib/r2.ts`. The R2 HTTP semantics (range, 206/416,
  304/412, if-range) are subtle and tested; do not rewrite.
- All validators and size caps from `src/api.ts`: `slugError`, `fileNameError`,
  `snippetIdError`, `snippetNameError`, `keyError`, `keyGuard`, `validTarget`,
  `MAX_UPLOAD_BYTES`, `MAX_SNIPPET_BYTES`, `tokenize`, `snippet*` helpers ->
  `lib/validate.ts`.
- KV helpers: `listKv`, `metadataString`, `byCreated`, `listLinks`,
  `listSnippets`, `listAllFiles`, `fileCreated` -> `lib/kv.ts`.
- The API business logic (`handleCreateLink`, `handleEditLink`, `handleUpload`,
  `handleRenameFile`, `handleCreateSnippet`, `handleEditSnippet`, deletes,
  `handleList`) moves nearly as-is; only how it is dispatched changes.

## What gets replaced

- `src/index.ts` manual dispatch -> Hono route registration.
- `handleApi` if/else -> a Hono sub-app with per-method routes and path params.
  Hono decodes `:slug`/`:name`/`:id`, so `decodeSegment` and the `path.slice`
  boilerplate go away. Method mismatches Hono answers with 405 automatically;
  keep explicit `Allow` values where the tests assert them.
- `authenticate` + `crossSite` -> `middleware/access.ts` and `middleware/csrf.ts`,
  applied to `/api` (and `/admin` for access). Same semantics: CSRF rejects on
  Origin mismatch only; access re-verifies as an edge backstop; unavailable -> 503.
- Inline templating -> `hono/jsx` server components for the admin page, snippet
  viewer, and markdown page. Removes `assertInlinable`, the `TOKENS`/`render`
  token maps, and the `rules` Text-import block in `wrangler.jsonc` for those
  files. A fresh nonce per response still flows into `<style nonce>` /
  `<script nonce>`.
  - Caveat: JSX does not protect a raw bundled `<script>` body from a literal
    `</script`. Keep a minimal guard when splicing the vendored hljs/app JS.

## Markdown rendering

- `.md` files on `f.eriz.cc`: render with `marked` server-side, return
  `text/html` under the existing `sandbox` CSP (no scripts). The sandbox
  contains any raw HTML in the markdown, so no sanitizer is needed and images
  still load. Keep the raw bytes available (e.g. current `/f/<name>` path or a
  query opt-out). This is the fix for the highlighting weirdness.
- Snippet `.md` at `/p/`: leave as source-highlighted for now. A rendered mode
  here runs on the app origin under a strict nonce CSP, so it would require
  sanitizing the marked output. Treat as an optional follow-on, not part of this
  migration.

## Migration sequence (keep the test suite green at each step)

The tests in `test/` (`api`, `router`, `files`, `snippet`, `auth`, `viewer`,
`admin`) assert request-in/response-out behavior via the workers vitest pool.
They are the safety net; run `npm test` after every step.

1. Add `hono`. In `index.ts`, stand up a Hono app whose routes call the existing
   `handleApi` / `handleAdmin` / `handleSnippet` / `serveFile` unchanged
   (strangler pattern). Proves host dispatch + precedence in Hono with zero
   logic change. Tests green.
2. Replace `handleApi`'s internal dispatch with a Hono `/api` sub-app; move
   `authenticate` and `crossSite` to middleware. Tests green.
3. Move `auth`, `r2`, `validate`, `kv`, `mime` into `lib/` (pure relocations).
   Add the reserved-route invariant test. Tests green.
4. Convert admin + snippet pages to `hono/jsx`; delete `assertInlinable` and the
   `TOKENS` templating; drop the corresponding `wrangler.jsonc` Text rules for
   admin/snippet HTML/CSS (keep whatever import mechanism the client hljs needs).
   Tests + viewer/admin tests green.
5. Add `lib/markdown.ts` and the `.md` render route on `f.eriz.cc`. New tests.
6. Delete dead code and reconcile `verify:vendor` scope.

## Invariant checklist (must survive the migration)

1. `workers_dev: false` and `preview_urls: false` stay - a non-Access hostname
   would expose the write API unauthenticated.
2. Two-origin isolation: files serve only from `f.eriz.cc` at root; `/api`,
   `/admin`, `/p`, `/f` only on `eriz.cc`; `/f/<name>` 301s to `f.eriz.cc`.
3. Sandbox CSP on the file host (`sandbox allow-scripts`, `sandbox` for markdown
   render, PDF exempt, `nosniff`).
4. Nonce CSP on admin + snippet viewer (`default-src 'none'`, script/style by
   nonce, fresh nonce per response).
5. Reserved-name / router pairing: single-char + dotted + `RESERVED` reserved by
   `slugError`; catch-all slug route last; new invariant test.
6. Read-side shape guards: `fileNameError` before R2, `snippetIdError` before KV,
   slug shape before lookup.
7. CSRF: reject `/api` writes on Origin mismatch vs `ALLOWED_ORIGIN`; missing
   Origin allowed (non-browser client).
8. Access backstop in the Worker for `/api` and `/admin`, even though the edge
   gates it; RS256 pinned; `AccessUnavailable` -> 503 fail-closed.
9. Upload: `content-length` required, `FixedLengthStream`, `MAX_UPLOAD_BYTES`,
   conditional `etagDoesNotMatch: "*"` put, streamed to R2.
10. Method gate: non-api paths GET/HEAD only, 405 + `Allow`.
11. `www.` redirect and `/robots.txt` precedence (robots shadows a file named
    robots.txt).
12. Keyspace separation: snippet ids may be single-char/dotted; slugs may not.
13. Metadata guarded-not-trusted: validate types on every KV metadata read.
14. Decode/validate ordering: `/p/` strips `+` before decoding; `f.eriz.cc`
    decodes then validates.
15. `bin/eriz.sh` API contract unchanged: same paths, query params, and status
    codes, so the CLI keeps working.

## Risks

- Host-based routing in Hono: confirm the chosen mechanism preserves the
  robots.txt-before-file-serving precedence across both hosts.
- Inline `<script>` escape risk persists with JSX; keep the closing-tag guard for
  spliced bundled JS.
- `marked` does not sanitize. Safe on `f.eriz.cc` (sandbox contains it); unsafe
on the app origin, so no `/p/` markdown rendering without a sanitizer.
</content>

</invoke>
