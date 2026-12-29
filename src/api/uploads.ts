import type { StartUploadResponse, UploadedPart } from "../shared/api-types";
import { PART_BYTES } from "../shared/limits";
import {
  beginCreate,
  beginReplace,
  completeUpload,
  resumeUpload,
} from "../store/files";
import { fileResponse, newKey, takenResponse } from "./files";
import {
  declaredLength,
  expiresAt,
  fileGuard,
  json,
  jsonBody,
  queryTtl,
  streamInto,
  type WriteLog,
} from "./http";

const MAX_PARTS = 10000;

// a multipart upload's parts as complete wants them, or null for a malformed list
function partsOf(body: Record<string, unknown>): UploadedPart[] | null {
  const { parts } = body;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const valid: UploadedPart[] = [];
  for (const part of parts as unknown[]) {
    if (!part || typeof part !== "object") return null;
    const { partNumber, etag } = part as Record<string, unknown>;
    if (typeof partNumber !== "number" || typeof etag !== "string") return null;
    valid.push({ partNumber, etag });
  }
  return valid;
}

// starts a file too big for one request, under the same naming rules as upload
// with replace, the new bytes keep the created time of the file they replace,
// and its expiry unless ?ttl sets or clears it
export async function handleStartUpload(
  env: Cloudflare.Env,
  params: URLSearchParams,
): Promise<Response> {
  const name = params.get("name") ?? "";
  const bad = fileGuard(name);
  if (bad) return bad;
  const replace = params.has("replace");
  // a replace keeps a name already stored, so the new-name rules do not apply
  const key = replace ? name : newKey(name, params.has("exact"));
  if (key instanceof Response) return key;
  const ttl = queryTtl(params);
  if (ttl instanceof Response) return ttl;

  const write = replace
    ? await beginReplace(env.FILES, key, { expires: expiresAt(ttl) })
    : await beginCreate(env.FILES, key, expiresAt(ttl) ?? null);
  if (write === "taken" || write === "held") return takenResponse(key, write);
  if (typeof write === "string") {
    return json({ error: `no such file: ${key}` }, 404);
  }
  const upload = await write.startMultipart();
  const body: StartUploadResponse = {
    name: key,
    uploadId: upload.uploadId,
    etag: write.replaces,
    expires: write.expires,
  };
  return json(body, 201);
}

export async function handleUploadPart(
  request: Request,
  env: Cloudflare.Env,
  uploadId: string,
  partText: string,
  params: URLSearchParams,
): Promise<Response> {
  const name = params.get("name") ?? "";
  const bad = fileGuard(name);
  if (bad) return bad;
  const partNumber = Number(partText);
  if (
    !Number.isInteger(partNumber) ||
    partNumber < 1 ||
    partNumber > MAX_PARTS
  ) {
    return json(
      { error: `part must be a whole number from 1 to ${MAX_PARTS}` },
      400,
    );
  }
  const length = declaredLength(request, PART_BYTES, "part");
  if (length instanceof Response) return length;

  const upload = resumeUpload(env.FILES, name, uploadId);
  const stored = await streamInto(request, length, (body) =>
    upload.uploadPart(partNumber, body),
  );
  // r2 rejects an unknown upload id the same way it fails, so blame the id
  if (stored instanceof Response && stored.status === 502) {
    return json({ error: "the part was not stored: check the upload id" }, 400);
  }
  if (stored instanceof Response) return stored;
  return json({
    partNumber: stored.value.partNumber,
    etag: stored.value.etag,
  });
}

export async function handleCompleteUpload(
  request: Request,
  env: Cloudflare.Env,
  uploadId: string,
  params: URLSearchParams,
  log: WriteLog,
): Promise<Response> {
  const name = params.get("name") ?? "";
  const bad = fileGuard(name);
  if (bad) return bad;
  const body = await jsonBody(request);
  if (body instanceof Response) return body;
  const parts = partsOf(body);
  if (parts === null) {
    return json({ error: "parts must be a list of { partNumber, etag }" }, 400);
  }
  let completed: Awaited<ReturnType<typeof completeUpload>>;
  try {
    completed = await completeUpload(
      env.FILES,
      name,
      uploadId,
      parts,
      params.get("etag"),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return json({ error: `could not complete the upload: ${message}` }, 400);
  }
  if (completed === "conflict") {
    return json(
      { error: `'${name}' changed during the upload, so it was aborted` },
      409,
    );
  }
  if (completed === "held") return takenResponse(name, completed);
  if (completed === "expired") {
    return json({ error: `'${name}' expired before the upload finished` }, 410);
  }
  log("file.complete", name);
  return json(fileResponse(name, completed.expires));
}

// r2 keeps an unfinished upload's parts for 7 days unless it is aborted
export async function handleAbortUpload(
  env: Cloudflare.Env,
  uploadId: string,
  params: URLSearchParams,
): Promise<Response> {
  const name = params.get("name") ?? "";
  const bad = fileGuard(name);
  if (bad) return bad;
  try {
    await resumeUpload(env.FILES, name, uploadId).abort();
  } catch {
    return json({ error: "no such upload" }, 404);
  }
  return new Response(null, { status: 204 });
}
