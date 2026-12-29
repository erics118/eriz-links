# eriz-links

A personal link shortener and file host, running as a single Cloudflare Worker
(`src/index.ts`). Links live in KV, files in R2. `/admin` and `/api` sit behind
Cloudflare Access. The `eriz` CLI (`cli/eriz.ts`) drives the API with an Access
service token read from `~/.config/eriz/credentials` (see `credentials.example`).
This flake builds it as `packages.eriz`. `~/nixos-config` installs it from there
and renders the credentials from sops.

## Two hosts

The host in a URL says who wrote the page a browser runs:

- **eriz.cc** serves pages the app wrote: link redirects (`eriz.cc/<slug>`),
  `/admin` and `/api`.
- **f.eriz.cc** serves uploaded bytes. Uploaded HTML can run script, so each
  response carries `Content-Security-Policy: sandbox allow-scripts`, which runs
  it on an opaque origin that reaches neither `/admin`, `/api`, nor `f.eriz.cc`
  itself (`src/host/files.ts`). PDFs are exempt from the CSP: a sandbox makes the
  built-in viewer download instead of render inline, its scripting is confined
  to that viewer, and `nosniff` already blocks a mislabeled html-as-pdf.

## Views

A file's URL serves the view its type calls for (`viewFile` in `src/index.ts`):

- HTML, PDF, images, audio and video as-is, under the sandbox above.
- Markdown rendered by `marked` (`src/host/markdown.ts`), under a scriptless
  `sandbox`.
- Other text and code in the highlighted viewer (`src/host/viewer.ts`). The
  viewer is a page the app wrote, so it runs under a nonce CSP instead of the
  sandbox.
  Text over 512 KiB is served raw.
- Anything else as its bytes, which the browser downloads.

Only a browser gets a rendered page. A request whose `Accept` lacks `text/html`,
such as `curl`, gets the bytes, and both responses carry `Vary: accept`. `?raw`
always gives the bytes and `?download` an attachment.

## Names and expiry

- An uploaded name gets a random token before its extension unless `exact` is
  set, so its URL cannot be guessed. A rename follows the same rule.
- `PUT /api/files/<name>` replaces a file's bytes and keeps its URL and created
  time. It keeps the expiry too, unless `?ttl=<seconds>` sets a new one or
  `?ttl=none` clears it. With `If-Match` set to the `etag` that
  `GET /api/files/<name>` sent, it fails with 412 if the file changed since.
- A file over 100 MB goes up in 50 MB parts through `/api/uploads`. Completing
  checks the name again and aborts with 409 if another write got there first.
- A `ttl` on a link sets its KV expiration. On a file it stamps `expires` in R2
  custom metadata. An expired file stops being served at once, and an hourly
  cron deletes it. Its name stays taken until then, so an upload or rename onto
  it fails with 409. A file's ttl counts from the start of its upload. A link
  edit takes `ttl` to set a new expiry or `ttl: null` to clear it.

## The CLI

Commands start with a noun: `eriz link` (alias `l`) for short links and
`eriz file` (alias `f`) for uploads, each followed by a command such as `add`
or `ls`. `eriz --help` lists them all, and `eriz link add --help` shows one. A
link is named by its slug or its URL, a file by its name or its URL. A URL
counts only on `eriz.cc`, `f.eriz.cc` or the hosts of `ERIZ_BASE`. Every
command but `file get` takes `--json`. Errors go to stderr, with exit status 2
for a usage error, 130 when interrupted and 1 for anything else. The CLI sends
the service token only to `https://eriz.cc`, so any other `ERIZ_BASE` needs
`ERIZ_ACCESS_JWT`.

## Reserved-name invariant

Name validation is **write-path only**. `slugError` and `fileNameError` in
`src/shared/validate.ts` reject a bad name at creation time, but the router does
not re-check on read: it resolves a slug straight from KV.

The router (`src/index.ts`) claims these before it ever does a slug lookup, in
order: the `www.` redirect, `/robots.txt`, the whole `f.eriz.cc` host, `/api`
and `/admin`. On top of that `slugError` reserves every single-character name
and every non-url-safe (e.g. dotted) name, and holds a `RESERVED` set of the
remaining multi-character route prefixes (`api`, `admin`).

Because reads are not guarded, the write-path rules and the router branches must
stay paired. Loosening `slugError` (or adding a router prefix without adding the
matching reservation) lets a slug be written that a router branch then shadows,
silently breaking that live link. `test/reserved.test.ts` guards the coupling: it
asserts every multi-character static top-level route on the Hono app is rejected
by `slugError`.

## Deploy

Push to `main`. Cloudflare's Git integration builds and deploys the Worker via
Workers Builds. There is no GitHub Actions workflow; an absent
`.github/workflows` does not mean no CI.

Run `npm run check` (vendor-hash check, typecheck, lint, format, tests) and
`nix fmt -- --ci` before pushing. The typecheck fails when
`worker-configuration.d.ts` is out of date, and `npm run types` regenerates it.

## Rate limiting

A WAF rate limiting rule guards the public read surface (file host + link
redirects) against a single-IP flood. It lives in the Cloudflare dashboard
(Security > Security rules), not the repo: 50 requests / 10s per IP, block for
10s, matching `f.eriz.cc` and non-`/api`/`/admin` paths on `eriz.cc`. `/api` and
`/admin` are Access-gated, so they are excluded to spare the admin UI's fan-out.

## Local development

The repo uses a Nix flake + direnv (`flake.nix`, `.envrc`); `direnv allow` drops
you into a shell with node, jq, curl, and the formatters. Then:

1. `cp .dev.vars.example .dev.vars`, once. It points `wrangler dev` at the
   local JWKS below instead of the real Access app.
2. `node scripts/dev-auth.mjs` in one terminal. It stands in for Cloudflare
   Access under `wrangler dev`: it serves a JWKS on `:9999` and prints a
   `CF_Authorization` cookie the Worker verifies exactly like a real token.
3. `npm run dev` (`wrangler dev`) in another.
4. Open `http://localhost:8787`, paste the printed cookie into that page's
   console, then reload `http://localhost:8787/admin`.

The dev key is regenerated on every start, so restarting `dev-auth` invalidates
the old cookie.

To drive the dev server with the CLI, hand it the `ERIZ_ACCESS_JWT` line
`dev-auth` prints:

    ERIZ_BASE=http://localhost:8787 ERIZ_ACCESS_JWT=<token> node cli/eriz.ts link ls

## License

MIT, in `LICENSE`. The vendored Highlight.js 11.11.1 bundles
`src/host/viewer/highlight.min.js` and `src/host/viewer/highlight-ocaml.min.js`
are under its BSD-3-Clause license, in `src/host/viewer/highlight.LICENSE`.
