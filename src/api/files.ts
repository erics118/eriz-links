import { fileUrl } from "../host/files";
import type { FileResponse } from "../shared/api-types";
import { MAX_UPLOAD_BYTES } from "../shared/limits";
import {
  RESERVED_FILE_NAMES,
  fileNameError,
  newFileNameError,
} from "../shared/validate";
import {
  MAX_PUT_BYTES,
  beginCreate,
  beginReplace,
  deleteFile,
  liveGet,
  liveHead,
  newFileKey,
  renameFile,
  type Taken,
} from "../store/files";
import {
  declaredLength,
  expiresAt,
  fileGuard,
  ifMatchOf,
  json,
  jsonBody,
  optionalBoolean,
  queryTtl,
  streamInto,
  type WriteLog,
} from "./http";

// the key a new file goes under, or the 400 for a bad name or one the token
// pushes past r2's limit
export function newKey(name: string, exact: boolean): string | Response {
  const bad = newFileNameError(name);
  if (bad) return json({ error: bad }, 400);
  const key = newFileKey(name, exact);
  if (RESERVED_FILE_NAMES.has(key)) {
    return json({ error: `'${key}' is reserved` }, 400);
  }
  const error = fileNameError(key);
  if (error === null) return key;
  return json({ error: exact ? error : `${error} with its token` }, 400);
}

export function takenResponse(key: string, taken: Taken): Response {
  return json(
    {
      error:
        taken === "held"
          ? `'${key}' belongs to an expired file and frees up within an hour`
          : `'${key}' already exists`,
    },
    409,
  );
}

export async function handleUpload(
  request: Request,
  env: Cloudflare.Env,
  params: URLSearchParams,
  log: WriteLog,
): Promise<Response> {
  const name = params.get("name") ?? "";
  const bad = fileGuard(name);
  if (bad) return bad;

  // unguessable by default: presence of exact is the opt-out, any value
  // so ?exact and ?exact=1 behave the same
  const key = newKey(name, params.has("exact"));
  if (key instanceof Response) return key;
  const ttl = queryTtl(params);
  if (ttl instanceof Response) return ttl;
  const length = declaredLength(request, MAX_UPLOAD_BYTES);
  if (length instanceof Response) return length;

  const write = await beginCreate(env.FILES, key, expiresAt(ttl) ?? null);
  if (typeof write === "string") return takenResponse(key, write);

  // the conditional write is atomic, so concurrent exact-name uploads cannot clobber
  const stored = await streamInto(request, length, (body) => write.put(body));
  // a failed put writes no object, so there is nothing to clean up
  if (stored instanceof Response) return stored;
  if (stored.value === null) {
    return json({ error: `'${key}' already exists` }, 409);
  }

  log("file.upload", key);
  return json(fileResponse(key, write.expires), 201);
}

export function fileResponse(
  name: string,
  expires: string | null,
): FileResponse {
  return { name, url: fileUrl(name), expires };
}

// the bytes for the cli's get and edit and the admin page's editor
// this is the app origin, so they go out as a sandboxed attachment that never renders
export async function handleReadFile(
  env: Cloudflare.Env,
  name: string,
): Promise<Response> {
  const bad = fileGuard(name);
  if (bad) return bad;
  const object = await liveGet(env.FILES, name);
  if (object === null) {
    return json({ error: `no such file: ${name}` }, 404);
  }
  return new Response(object.body, { headers: readHeaders(object) });
}

// the headers a read would send, without opening the body
export async function handleHeadFile(
  env: Cloudflare.Env,
  name: string,
): Promise<Response> {
  const bad = fileGuard(name);
  if (bad) return bad;
  const object = await liveHead(env.FILES, name);
  if (object === null) {
    return json({ error: `no such file: ${name}` }, 404);
  }
  return new Response(null, { headers: readHeaders(object) });
}

function readHeaders(object: R2Object): HeadersInit {
  return {
    // sent back as If-Match on the PUT that saves an edit
    etag: object.httpEtag,
    "content-type": "application/octet-stream",
    "content-length": String(object.size),
    "content-disposition": "attachment",
    "content-security-policy": "sandbox",
    "x-content-type-options": "nosniff",
  };
}

// new bytes under the same name, so the url and created time stay
// the expiry stays too unless ?ttl sets or clears it
export async function handleReplaceFile(
  request: Request,
  env: Cloudflare.Env,
  name: string,
  params: URLSearchParams,
  log: WriteLog,
): Promise<Response> {
  const bad = fileGuard(name);
  if (bad) return bad;
  const ttl = queryTtl(params);
  if (ttl instanceof Response) return ttl;
  const length = declaredLength(request, MAX_UPLOAD_BYTES);
  if (length instanceof Response) return length;

  const write = await beginReplace(env.FILES, name, {
    expires: expiresAt(ttl),
    ifMatch: ifMatchOf(request),
  });
  if (write === "missing") {
    return json({ error: `no such file: ${name}` }, 404);
  }
  if (write === "changed") {
    return json({ error: `'${name}' changed since it was read` }, 412);
  }

  // the swap is atomic: a replace racing another write lands nothing
  const stored = await streamInto(request, length, (body) => write.put(body));
  if (stored instanceof Response) return stored;
  if (stored.value === null) {
    return json(
      { error: `'${name}' changed during the replace, try again` },
      409,
    );
  }
  log("file.replace", name);
  return json(fileResponse(name, write.expires));
}

// rename only: the bytes are never replaced
// the new name gets a fresh token unless exact, the same rule as upload
export async function handleRenameFile(
  request: Request,
  env: Cloudflare.Env,
  name: string,
  log: WriteLog,
): Promise<Response> {
  const bad = fileGuard(name);
  if (bad) return bad;

  const body = await jsonBody(request);
  if (body instanceof Response) return body;

  const { name: requested } = body;
  if (typeof requested !== "string") {
    return json({ error: "name must be a string" }, 400);
  }
  const exact = optionalBoolean(body, "exact");
  if (exact instanceof Response) return exact;

  const target = newKey(requested, exact ?? false);
  if (target instanceof Response) return target;
  const renamed = await renameFile(env.FILES, name, target);
  if (renamed === "missing") {
    return json({ error: `no such file: ${name}` }, 404);
  }
  if (renamed === "taken" || renamed === "held") {
    return takenResponse(target, renamed);
  }
  if (renamed === "too large") {
    return json(
      { error: `a file over ${MAX_PUT_BYTES} bytes cannot be renamed` },
      413,
    );
  }
  if (target !== name) log("file.rename", target, name);
  return json(fileResponse(target, renamed.expires));
}

export async function handleDeleteFile(
  env: Cloudflare.Env,
  name: string,
  log: WriteLog,
): Promise<Response> {
  const bad = fileGuard(name);
  if (bad) return bad;
  if (!(await deleteFile(env.FILES, name))) {
    return json({ error: `no such file: ${name}` }, 404);
  }
  log("file.delete", name);
  return new Response(null, { status: 204 });
}
