import { Hono, type Context } from "hono";
import { authenticate } from "../auth/auth";
import {
  handleDeleteFile,
  handleHeadFile,
  handleReadFile,
  handleRenameFile,
  handleReplaceFile,
  handleUpload,
} from "./files";
import {
  forbidden,
  json,
  methodNotAllowed,
  unavailable,
  writeLog,
  type WriteLog,
} from "./http";
import { handleCreateLink, handleDeleteLink, handleEditLink } from "./links";
import { handleList } from "./list";
import {
  handleAbortUpload,
  handleCompleteUpload,
  handleStartUpload,
  handleUploadPart,
} from "./uploads";

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

// reject on mismatch, not absence: browsers always send origin on a cross-origin write
// a missing one is a non-browser client (curl, a service token) that cannot be a csrf vector
// opts out by safe method, so a verb added later is covered
function crossSite(request: Request, env: Cloudflare.Env): boolean {
  if (request.method === "GET" || request.method === "HEAD") return false;
  const origin = request.headers.get("origin");
  return origin !== null && origin !== env.ALLOWED_ORIGIN;
}

type ApiEnv = {
  Bindings: Cloudflare.Env;
  Variables: { email: string };
};

// the decoded rest of the path after `prefix`, or the 400 for a malformed one
// decoded here, not via a hono param, so a bad %-escape stays a 400, not a 404
function decodedSegment(
  c: Context<ApiEnv>,
  prefix: string,
  label: string,
): string | Response {
  const path = new URL(c.req.url).pathname.replace(/\/+$/, "");
  const value = decodeSegment(path.slice(prefix.length));
  return value === null ? json({ error: `invalid ${label}` }, 400) : value;
}

const originOf = (c: Context<ApiEnv>): string => new URL(c.req.url).origin;
const searchOf = (c: Context<ApiEnv>): URLSearchParams =>
  new URL(c.req.url).searchParams;
const logOf = (c: Context<ApiEnv>): WriteLog =>
  writeLog(c.get("email"), c.req.raw);

// trailing-slash tolerance comes from the parent's strict:false; a mounted
// sub-app does not carry its own option
export const apiApp = new Hono<ApiEnv>();

// first, so the rejections below carry it too
apiApp.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "private, no-store");
});

// csrf then access, both before any route, so an unmatched path still rejects a
// cross-site or unauthenticated request rather than reaching the 404
apiApp.use("*", async (c, next) => {
  if (crossSite(c.req.raw, c.env)) return forbidden();
  return next();
});
apiApp.use("*", async (c, next) => {
  // access should already have blocked this, but never rely on the edge alone
  const authentication = await authenticate(c.req.raw, c.env);
  if (authentication.kind === "invalid") return forbidden();
  if (authentication.kind === "unavailable") return unavailable();
  c.set("email", authentication.email);
  return next();
});

apiApp.on(["GET", "HEAD"], "/list", (c) =>
  handleList(c.env, c.get("email"), originOf(c)),
);
apiApp.all("/list", () => methodNotAllowed("GET, HEAD"));

apiApp.post("/links", (c) =>
  handleCreateLink(c.req.raw, c.env, originOf(c), logOf(c)),
);
apiApp.all("/links", () => methodNotAllowed("POST"));

// a wildcard, not a :param, so a multi-segment tail still reaches the handler
// and is rejected by the key guard rather than 404ing as an unmatched route
// one route per method, so no method can fall through to a write
apiApp.patch("/links/*", (c) => {
  const slug = decodedSegment(c, "/api/links/", "slug");
  if (slug instanceof Response) return slug;
  return handleEditLink(c.req.raw, c.env, slug, originOf(c), logOf(c));
});
apiApp.delete("/links/*", (c) => {
  const slug = decodedSegment(c, "/api/links/", "slug");
  if (slug instanceof Response) return slug;
  return handleDeleteLink(c.env, slug, logOf(c));
});
apiApp.all("/links/*", () => methodNotAllowed("PATCH, DELETE"));

apiApp.post("/files", (c) =>
  handleUpload(c.req.raw, c.env, searchOf(c), logOf(c)),
);
apiApp.all("/files", () => methodNotAllowed("POST"));

// a wildcard, not a :param, so a multi-segment tail still reaches the handler
// and is rejected by the file name guard rather than 404ing as an unmatched route
// hono serves HEAD from the get route with c.req.method still HEAD
apiApp.get("/files/*", (c) => {
  const name = decodedSegment(c, "/api/files/", "file name");
  if (name instanceof Response) return name;
  return c.req.method === "HEAD"
    ? handleHeadFile(c.env, name)
    : handleReadFile(c.env, name);
});
apiApp.put("/files/*", (c) => {
  const name = decodedSegment(c, "/api/files/", "file name");
  if (name instanceof Response) return name;
  return handleReplaceFile(c.req.raw, c.env, name, searchOf(c), logOf(c));
});
apiApp.patch("/files/*", (c) => {
  const name = decodedSegment(c, "/api/files/", "file name");
  if (name instanceof Response) return name;
  return handleRenameFile(c.req.raw, c.env, name, logOf(c));
});
apiApp.delete("/files/*", (c) => {
  const name = decodedSegment(c, "/api/files/", "file name");
  if (name instanceof Response) return name;
  return handleDeleteFile(c.env, name, logOf(c));
});
apiApp.all("/files/*", () => methodNotAllowed("GET, HEAD, PUT, PATCH, DELETE"));

// a file over the single-request cap goes up in parts
// the key rides in ?name because r2 needs it beside the upload id
apiApp.post("/uploads", (c) => handleStartUpload(c.env, searchOf(c)));
apiApp.all("/uploads", () => methodNotAllowed("POST"));
apiApp.post("/uploads/:id/complete", (c) =>
  handleCompleteUpload(
    c.req.raw,
    c.env,
    c.req.param("id"),
    searchOf(c),
    logOf(c),
  ),
);
apiApp.put("/uploads/:id/:part", (c) =>
  handleUploadPart(
    c.req.raw,
    c.env,
    c.req.param("id"),
    c.req.param("part"),
    searchOf(c),
  ),
);
apiApp.delete("/uploads/:id", (c) =>
  handleAbortUpload(c.env, c.req.param("id"), searchOf(c)),
);
apiApp.all("/uploads/:id/complete", () => methodNotAllowed("POST"));
apiApp.all("/uploads/:id/:part", () => methodNotAllowed("PUT"));
apiApp.all("/uploads/:id", () => methodNotAllowed("DELETE"));

// a mounted sub-app's notFound is never consulted, so a last-registered
// catch-all stands in for it: it runs only when no api route above matched, and
// before the parent's slug catch-all
apiApp.all("*", () => json({ error: "not found" }, 404));
