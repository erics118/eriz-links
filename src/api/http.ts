import { fileNameError, keyError, ttlError } from "../shared/validate";

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function forbidden(): Response {
  return json({ error: "forbidden" }, 403);
}

export function unavailable(): Response {
  return json({ error: "authentication unavailable" }, 503);
}

export function methodNotAllowed(allow: string): Response {
  const response = json({ error: "method not allowed" }, 405);
  response.headers.set("allow", allow);
  return response;
}

// one json line per successful write, so workers logs show who changed what
export type WriteLog = (action: string, key: string, from?: string) => void;

export function writeLog(identity: string, request: Request): WriteLog {
  const ray = request.headers.get("cf-ray");
  return (action, key, from) => {
    const line = from === undefined ? { key } : { key, from };
    console.log(
      JSON.stringify({ event: "write", identity, action, ...line, ray }),
    );
  };
}

// the parsed object, or the 400 to return
export async function jsonBody(
  request: Request,
): Promise<Record<string, unknown> | Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "body must be json" }, 400);
  }
  if (!body || typeof body !== "object") {
    return json({ error: "body must be json" }, 400);
  }
  return body as Record<string, unknown>;
}

// an absent field, the string, or the 400 when present and not a string
export function optionalString(
  body: Record<string, unknown>,
  field: string,
): string | undefined | Response {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  return json({ error: `${field} must be a string` }, 400);
}

// an absent field, the boolean, or the 400 when present and not a boolean
export function optionalBoolean(
  body: Record<string, unknown>,
  field: string,
): boolean | undefined | Response {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  return json({ error: `${field} must be a boolean` }, 400);
}

// the 400 for a bad slug shape, or null
export function keyGuard(label: string, key: string): Response | null {
  const shape = keyError(label, key);
  return shape ? json({ error: shape }, 400) : null;
}

// the 400 for a bad file name, or null
export function fileGuard(name: string): Response | null {
  const shape = fileNameError(name);
  return shape ? json({ error: shape }, 400) : null;
}

// the expiry stamp for a ttl in seconds
// null (no expiry) and undefined (keep the current one) pass through
export function expiresAt(
  ttl: number | null | undefined,
): string | null | undefined {
  return typeof ttl === "number"
    ? new Date(Date.now() + ttl * 1000).toISOString()
    : ttl;
}

// ?ttl=<seconds> or ?ttl=none on an upload or replace
// undefined when absent, null for none, or the 400
export function queryTtl(
  params: URLSearchParams,
): number | null | undefined | Response {
  const raw = params.get("ttl");
  if (raw === null) return undefined;
  if (raw === "none") return null;
  const ttl = raw === "" ? Number.NaN : Number(raw);
  const error = ttlError(ttl);
  return error ? json({ error }, 400) : ttl;
}

// the etags an If-Match header lists, or undefined when any version will do
export function ifMatchOf(request: Request): string[] | undefined {
  const header = request.headers.get("if-match");
  if (header === null || header.trim() === "*") return undefined;
  return header.split(",").map((tag) => tag.trim());
}

export function tooLarge(label: string, cap: number): Response {
  return json({ error: `${label} exceeds ${cap} bytes` }, 413);
}

// size is settled before a byte is read, refusing an oversized body up front
export function declaredLength(
  request: Request,
  cap: number,
  label = "file",
): number | Response {
  const declared = request.headers.get("content-length");
  if (declared === null) {
    return json({ error: "content-length is required" }, 411);
  }
  // a non-integer or negative length would break FixedLengthStream, so reject it
  // before that rather than let the pin throw an uncaught 500
  const length = Number(declared);
  if (!Number.isInteger(length) || length < 0) {
    return json(
      { error: "content-length must be a non-negative integer" },
      400,
    );
  }
  if (length > cap) return tooLarge(label, cap);
  return length;
}

// streams the body into r2 so the worker never buffers it against the isolate memory cap
// r2 needs a known length, so FixedLengthStream pins it and a mismatched body errors
// either failure rejects both sides, and the bytes counted on the way tell them apart
export async function streamInto<T>(
  request: Request,
  length: number,
  write: (body: ReadableStream) => Promise<T>,
): Promise<{ value: T } | Response> {
  let received = 0;
  let ended = false;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      controller.enqueue(chunk);
    },
    flush() {
      ended = true;
    },
  });
  const { readable, writable } = new FixedLengthStream(length);
  const body = request.body ?? new Blob([]).stream();
  const [pumped, stored] = await Promise.allSettled([
    body.pipeThrough(counter).pipeTo(writable),
    write(readable),
  ]);
  if (stored.status === "fulfilled" && pumped.status === "fulfilled") {
    return { value: stored.value };
  }
  console.error(
    JSON.stringify({
      event: "upload_failed",
      length,
      received,
      body: pumped.status === "rejected" ? String(pumped.reason) : null,
      storage: stored.status === "rejected" ? String(stored.reason) : null,
    }),
  );
  if (received > length || (ended && received !== length)) {
    return json(
      {
        error: `the body does not match its content-length of ${length} bytes`,
      },
      400,
    );
  }
  return json({ error: "the file could not be stored, try again" }, 502);
}
