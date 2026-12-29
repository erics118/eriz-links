import { Hono } from "hono";
import { handleAdmin } from "./admin/admin";
import { apiApp } from "./api/app";
import {
  FILE_HOST,
  FILE_ORIGIN,
  notFound,
  serveFile,
  serveMarkdown,
} from "./host/files";
import { isMarkdown } from "./host/markdown";
import { isText } from "./host/mime";
import { serveViewer } from "./host/viewer";
import { MAX_SLUG_BYTES, fileNameError, validTarget } from "./shared/validate";
import { deleteExpiredFiles, isExpired } from "./store/files";
import { metadataString } from "./store/links";

const PORTFOLIO = "https://ericzshen.com";
const ROBOTS = "User-agent: *\nDisallow: /\n";

function isApiPath(pathname: string): boolean {
  return pathname === "/api" || pathname.startsWith("/api/");
}

// strict:false so a trailing slash on /api or /admin resolves the same route
// the file host and slug branches read the raw url, so it only changes route
// matching for those two prefixes
export const app = new Hono<{ Bindings: Cloudflare.Env }>({ strict: false });

// writes are only allowed under /api/
// non-api paths accept only GET and HEAD
app.use("*", async (c, next) => {
  const { pathname } = new URL(c.req.url);
  if (
    !isApiPath(pathname) &&
    c.req.method !== "GET" &&
    c.req.method !== "HEAD"
  ) {
    return new Response("method not allowed", {
      status: 405,
      headers: { allow: "GET, HEAD" },
    });
  }
  return next();
});

app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  if (url.hostname.startsWith("www.")) {
    url.hostname = url.hostname.slice(4);
    return Response.redirect(url.toString(), 301);
  }
  return next();
});

// precedes the file host so it shadows any file named robots.txt
app.use("*", async (c, next) => {
  if (new URL(c.req.url).pathname === "/robots.txt") {
    return new Response(ROBOTS, {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  return next();
});

// a browser navigating to a page asks for html, curl and fetch() do not
function wantsHtml(request: Request): boolean {
  return (request.headers.get("accept") ?? "").includes("text/html");
}

// the view a file's type calls for
// ?download and ?raw always win, and only a browser gets a rendered page
function viewFile(
  request: Request,
  env: Cloudflare.Env,
  url: URL,
  key: string,
): Promise<Response> {
  const { searchParams } = url;
  if (searchParams.has("download")) {
    return serveFile(request, env.FILES, key, { download: true });
  }
  if (searchParams.has("raw") || !wantsHtml(request)) {
    return serveFile(request, env.FILES, key);
  }
  if (isMarkdown(key)) {
    return serveMarkdown(request, env.FILES, key, env.CF_VERSION_METADATA.id);
  }
  if (isText(key)) return serveViewer(request, env.FILES, key);
  return serveFile(request, env.FILES, key);
}

// files serve from their own origin at the root
app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  if (url.hostname !== FILE_HOST) return next();
  // decode the raw path ourselves; a decoded key is never a hono param here
  let key: string;
  try {
    key = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return notFound();
  }
  // read-side shape guard mirrors the upload rules
  // a malformed key never reaches r2, so safety does not ride on it returning null
  if (fileNameError(key)) return notFound();
  return viewFile(c.req.raw, c.env, url, key);
});

app.route("/api", apiApp);

app.all("/admin", (c) => handleAdmin(c.req.raw, c.env));

// the old apex /f/ path 301s to the file origin; slug lookup and the portfolio
// fallback close out the read side
app.all("*", async (c) => {
  const url = new URL(c.req.url);
  const { pathname } = url;
  // keep the path encoded and let the file host validate it
  if (pathname.startsWith("/f/")) {
    return Response.redirect(
      `${FILE_ORIGIN}/${pathname.slice(3)}${url.search}`,
      301,
    );
  }
  const slug = pathname.replace(/^\/+|\/+$/g, "");
  // the raw path is ascii, so its length is its byte count
  if (slug && !slug.includes("/") && slug.length <= MAX_SLUG_BYTES) {
    // an edit near expiry leaves kv's own expiration later than the stamp
    const { value: target, metadata } =
      await c.env.LINKS.getWithMetadata<Record<string, unknown>>(slug);
    const expires = metadataString(metadata, "expires");
    if (target && validTarget(target) && !isExpired(expires)) {
      return Response.redirect(target, 302);
    }
  }
  return Response.redirect(PORTFOLIO, 302);
});

export default {
  fetch: app.fetch,
  // links expire in kv on their own, files only when this deletes them
  async scheduled(_controller, env, _ctx) {
    const names = await deleteExpiredFiles(env.FILES);
    if (names.length > 0) {
      console.log(JSON.stringify({ event: "expired_files_deleted", names }));
    }
  },
} satisfies ExportedHandler<Cloudflare.Env>;
