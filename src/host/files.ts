import { MAX_VIEW_BYTES } from "../shared/limits";
import { liveGet, liveHead, liveText } from "../store/files";
import { renderMarkdown } from "./markdown";
import { isText } from "./mime";

// no-cache stores the response but revalidates via the etag every time, so an
// overwrite or delete of a user-chosen key is never served stale
const DEFAULT_CACHE_CONTROL = "no-cache";

// uploaded files serve from their own origin, isolated from /admin and /api
export const FILE_HOST = "f.eriz.cc";
export const FILE_ORIGIN = `https://${FILE_HOST}`;

export function fileUrl(key: string): string {
  return `${FILE_ORIGIN}/${encodeURIComponent(key)}`;
}

function setSandboxHeaders(headers: Headers, allowScripts: boolean): void {
  headers.set("x-content-type-options", "nosniff");
  const type = (headers.get("content-type") ?? "").split(";")[0]?.trim();
  // pdf is exempt: a sandbox forces the built-in viewer to download instead of
  // render inline, and nosniff already blocks a mislabeled html-as-pdf
  if (type !== "application/pdf") {
    headers.set(
      "content-security-policy",
      allowScripts ? "sandbox allow-scripts" : "sandbox",
    );
  }
}

export function notFound(): Response {
  const headers = new Headers({ "content-type": "text/plain; charset=utf-8" });
  setSandboxHeaders(headers, false);
  return new Response("not found", { status: 404, headers });
}

// encodeURIComponent leaves !'()* raw, but rfc 5987 attr-char excludes them
// and ' is the filename* delimiter, so percent-encode those five too
function contentDisposition(filename: string): string {
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename*=UTF-8''${encoded}`;
}

// a text file's url answers a browser with a page and curl with the bytes
// so a cache has to key the two apart
function setVary(headers: Headers, key: string): void {
  if (isText(key)) headers.set("vary", "accept");
}

// a .md served as rendered html instead of raw bytes
// no allow-scripts: marked passes through any raw html the markdown carries, so
// the plain sandbox is what neutralizes a script rather than escaping
export async function serveMarkdown(
  request: Request,
  bucket: R2Bucket,
  key: string,
  version: string,
): Promise<Response> {
  // head first: a 304 or an oversized fallback never fetches the body
  const head = await liveHead(bucket, key);
  if (!head) return notFound();
  // a renderable document has a ceiling; a larger .md streams raw rather than
  // buffering a multi-mb body against the isolate memory cap
  if (head.size > MAX_VIEW_BYTES) return serveFile(request, bucket, key);

  // the rendered html is its own representation, so it carries an etag distinct
  // from the raw file's; ?raw and the render never share a cached entry
  // it also depends on marked and the stylesheet, so the deployed version keys it
  const etag = `"md-${version}-${head.etag}"`;
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": DEFAULT_CACHE_CONTROL,
    vary: "accept",
    etag,
  });
  setSandboxHeaders(headers, false);

  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch && etagMatches(ifNoneMatch, etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") return new Response(null, { headers });

  const read = await liveText(bucket, key, MAX_VIEW_BYTES);
  // deleted or replaced between the head and the get
  if (read === "missing") return notFound();
  if (read === "too large") return serveFile(request, bucket, key);
  return new Response(renderMarkdown(read.text, key), { headers });
}

function etagMatches(header: string, etag: string): boolean {
  return (
    header.trim() === "*" ||
    header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag)
  );
}

// r2 collapses every onlyIf precondition into one bodyless result, so reconstruct
// the rfc 9110 order from the metadata it still returns: a failed if-match or
// if-unmodified-since is 412, otherwise a held if-none-match/if-modified-since is 304
function conditionalStatus(request: Request, object: R2Object): 304 | 412 {
  const ifMatch = request.headers.get("if-match");
  if (ifMatch) return etagMatches(ifMatch, object.httpEtag) ? 304 : 412;
  const ius = request.headers.get("if-unmodified-since");
  const since = ius ? Date.parse(ius) : NaN;
  return !Number.isNaN(since) && object.uploaded.getTime() > since ? 412 : 304;
}

// the status a HEAD's preconditions give, in rfc 9110 order
function headStatus(request: Request, object: R2Object): 200 | 304 | 412 {
  const ifMatch = request.headers.get("if-match");
  const ius = Date.parse(request.headers.get("if-unmodified-since") ?? "");
  if (ifMatch !== null) {
    if (!etagMatches(ifMatch, object.httpEtag)) return 412;
  } else if (!Number.isNaN(ius) && object.uploaded.getTime() > ius) {
    return 412;
  }
  const ifNoneMatch = request.headers.get("if-none-match");
  const ims = Date.parse(request.headers.get("if-modified-since") ?? "");
  if (ifNoneMatch !== null) {
    return etagMatches(ifNoneMatch, object.httpEtag) ? 304 : 200;
  }
  return !Number.isNaN(ims) && object.uploaded.getTime() <= ims ? 304 : 200;
}

function fileHeaders(
  object: R2Object,
  key: string,
  download: boolean,
): Headers {
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("accept-ranges", "bytes");
  if (!headers.has("cache-control")) {
    headers.set("cache-control", DEFAULT_CACHE_CONTROL);
  }
  // allow-scripts runs a page's own scripts under an opaque origin
  setSandboxHeaders(headers, true);
  setVary(headers, key);
  if (download) headers.set("content-disposition", contentDisposition(key));
  return headers;
}

// head, not get: the runtime drops a HEAD's body, so a stream would go unread
// range applies to GET only, so a HEAD describes the whole file
async function headFile(
  request: Request,
  bucket: R2Bucket,
  key: string,
  download: boolean,
): Promise<Response> {
  const object = await liveHead(bucket, key);
  if (!object) return notFound();
  const headers = fileHeaders(object, key, download);
  const status = headStatus(request, object);
  if (status === 200) headers.set("content-length", String(object.size));
  return new Response(null, { status, headers });
}

export async function serveFile(
  request: Request,
  bucket: R2Bucket,
  key: string,
  { download = false }: { download?: boolean } = {},
): Promise<Response> {
  if (request.method === "HEAD") {
    return headFile(request, bucket, key, download);
  }
  let object: R2Object | R2ObjectBody | null;
  try {
    object = await liveGet(bucket, key, {
      range: request.headers,
      onlyIf: request.headers,
    });
  } catch {
    // production r2 throws on a range it cannot satisfy, such as bytes=-0 or a
    // start past the end, so serve the whole object and let the 416 check below run
    object = await liveGet(bucket, key, { onlyIf: request.headers });
  }
  if (!object) return notFound();

  // r2 ignores if-range; a range resumed after an overwrite would splice mismatched
  // bytes, so on an etag mismatch the range is void and the whole object is served
  const ifRange = request.headers.get("if-range");
  const rangeHeader = request.headers.get("range");
  const rangeIgnored =
    ifRange !== null && "body" in object && ifRange !== object.httpEtag;
  if (rangeHeader && rangeIgnored && "body" in object) {
    await object.body.cancel();
    object = await liveGet(bucket, key, { onlyIf: request.headers });
    if (!object) return notFound();
  }

  const headers = fileHeaders(object, key, download);

  if (!("body" in object)) {
    const status = conditionalStatus(request, object);
    return new Response(null, { status, headers });
  }

  const size = object.size;

  // some runtimes clamp an out-of-range request to the full object, so parse the
  // requested start ourselves and answer an unsatisfiable range with 416
  const startMatch =
    rangeHeader && !rangeIgnored
      ? /^bytes=(\d+)-/.exec(rangeHeader.trim())
      : null;
  if (startMatch && Number(startMatch[1]) >= size) {
    await object.body.cancel();
    headers.set("content-range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }

  let start = 0;
  let end = size - 1;

  if (object.range) {
    // some runtimes return all of offset/length/suffix (unused ones set to
    // undefined) rather than only the keys for the matched variant, so check
    // values instead of narrowing with `in`
    const range = object.range as {
      offset?: number;
      length?: number;
      suffix?: number;
    };
    if (typeof range.suffix === "number") {
      start = Math.max(0, size - range.suffix);
    } else {
      start = range.offset ?? 0;
      // production r2 may report the length asked for rather than the bytes sent
      end =
        range.length === undefined
          ? size - 1
          : Math.min(start + range.length, size) - 1;
    }
  }

  const partial = start !== 0 || end !== size - 1;
  if (partial) {
    headers.set("content-range", `bytes ${start}-${end}/${size}`);
  }
  headers.set("content-length", String(end - start + 1));

  return new Response(object.body, { status: partial ? 206 : 200, headers });
}
