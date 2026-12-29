import { contentType } from "../host/mime";
import { tokenize } from "../shared/validate";

// every read and write of a file object goes through here
// an expired object the hourly sweep has not deleted yet reads as absent

type FileTimes = { created: string; expires: string | null };

export type StoredFile = FileTimes & { name: string; size: number };

// an unparseable stamp never expires, so a bad value cannot delete a file
export function isExpired(expires: string | null, now = Date.now()): boolean {
  if (expires === null) return false;
  const at = Date.parse(expires);
  return !Number.isNaN(at) && at <= now;
}

// a copy resets r2's upload time, so a rename or replace pins the original here
function timesOf(object: R2Object): FileTimes {
  return {
    created: object.customMetadata?.created ?? object.uploaded.toISOString(),
    expires: object.customMetadata?.expires ?? null,
  };
}

function live<T extends R2Object>(object: T | null): T | null {
  return object === null || isExpired(timesOf(object).expires) ? null : object;
}

export async function liveHead(
  bucket: R2Bucket,
  key: string,
): Promise<R2Object | null> {
  return live(await bucket.head(key));
}

// with onlyIf, a failed precondition gives the object without its body
export async function liveGet(
  bucket: R2Bucket,
  key: string,
): Promise<R2ObjectBody | null>;
export async function liveGet(
  bucket: R2Bucket,
  key: string,
  options: R2GetOptions,
): Promise<R2ObjectBody | R2Object | null>;
export async function liveGet(
  bucket: R2Bucket,
  key: string,
  options?: R2GetOptions,
): Promise<R2ObjectBody | R2Object | null> {
  const object = await bucket.get(key, options);
  if (object !== null && live(object) === null && "body" in object) {
    await object.body.cancel();
  }
  return live(object);
}

// a live file's text from one get, for the viewer and the markdown render
// the cap applies to the object fetched, so a replace after a head cannot slip a big body in
export async function liveText(
  bucket: R2Bucket,
  key: string,
  cap: number,
): Promise<{ text: string } | "missing" | "too large"> {
  const object = await liveGet(bucket, key);
  if (object === null) return "missing";
  if (object.size > cap) {
    await object.body.cancel();
    return "too large";
  }
  return { text: await object.text() };
}

export function newFileKey(name: string, exact: boolean): string {
  return exact ? name : tokenize(name);
}

// a write checked against the object it replaces, so the bytes can stream in after
export type FileWrite = {
  // the expiry stamp the new bytes carry
  expires: string | null;
  // the http etag of the live file this write replaces, null for a new file
  replaces: string | null;
  // null when the key changed since the check, and then nothing lands
  put(body: ReadableStream): Promise<R2Object | null>;
  // r2 checks nothing when a multipart upload completes
  startMultipart(): Promise<R2MultipartUpload>;
};

function fileWrite(
  bucket: R2Bucket,
  key: string,
  { created, expires }: FileTimes,
  onlyIf: R2Conditional,
  replaces: string | null,
): FileWrite {
  const options = {
    httpMetadata: { contentType: contentType(key) },
    customMetadata: expires === null ? { created } : { created, expires },
  };
  return {
    expires,
    replaces,
    put: (body) => bucket.put(key, body, { ...options, onlyIf }),
    startMultipart: () => bucket.createMultipartUpload(key, options),
  };
}

// why a new file cannot go at a key: a live file has it, or an expired one holds it
// until the sweep, which deletes by name and would take a new file there with it
export type Taken = "taken" | "held";

async function takenBy(bucket: R2Bucket, key: string): Promise<Taken | null> {
  const current = await bucket.head(key);
  if (current === null) return null;
  return live(current) === null ? "held" : "taken";
}

// the conditional write is atomic: a racing write lands nothing
async function createWrite(
  bucket: R2Bucket,
  key: string,
  times: FileTimes,
): Promise<FileWrite | Taken> {
  const taken = await takenBy(bucket, key);
  if (taken !== null) return taken;
  return fileWrite(bucket, key, times, { etagDoesNotMatch: "*" }, null);
}

// a new file at key, or why the key is taken
export function beginCreate(
  bucket: R2Bucket,
  key: string,
  expires: string | null,
): Promise<FileWrite | Taken> {
  return createWrite(bucket, key, {
    created: new Date().toISOString(),
    expires,
  });
}

export type ReplaceOptions = {
  // a new stamp, null to clear it, or undefined to keep the current one
  expires?: string | null | undefined;
  // http etags the caller read, one of which the live file must still carry
  ifMatch?: string[] | undefined;
};

// new bytes for the live file at key, keeping its created time
export async function beginReplace(
  bucket: R2Bucket,
  key: string,
  { expires, ifMatch }: ReplaceOptions = {},
): Promise<FileWrite | "missing" | "changed"> {
  const current = await liveHead(bucket, key);
  if (current === null) return "missing";
  if (ifMatch !== undefined && !ifMatch.includes(current.httpEtag)) {
    return "changed";
  }
  const times = timesOf(current);
  return fileWrite(
    bucket,
    key,
    {
      created: times.created,
      expires: expires === undefined ? times.expires : expires,
    },
    { etagMatches: current.etag },
    current.httpEtag,
  );
}

// r2's single-put cap, which a rename's one-put copy must fit under
// r2's limits page gives it as 5 GiB and as 5 MiB less, and this takes the lower
export const MAX_PUT_BYTES = 5 * 1024 ** 3 - 5 * 1024 ** 2;

// the bytes are copied, never changed, and the times carry across
// the result holds the expiry the renamed file keeps
export async function renameFile(
  bucket: R2Bucket,
  from: string,
  to: string,
): Promise<{ expires: string | null } | "missing" | Taken | "too large"> {
  if (to === from) {
    const current = await liveHead(bucket, from);
    return current === null ? "missing" : { expires: timesOf(current).expires };
  }
  const object = await liveGet(bucket, from);
  if (object === null) return "missing";
  if (object.size > MAX_PUT_BYTES) {
    await object.body.cancel();
    return "too large";
  }
  const times = timesOf(object);
  const write = await createWrite(bucket, to, times);
  if (typeof write === "string") {
    await object.body.cancel();
    return write;
  }
  if ((await write.put(object.body)) === null) return "taken";
  await bucket.delete(from);
  return { expires: times.expires };
}

// false when nothing is stored at key
// an expired object still counts, so a delete clears it ahead of the sweep
export async function deleteFile(
  bucket: R2Bucket,
  key: string,
): Promise<boolean> {
  // r2 delete is idempotent, so check first or a typo reports success
  if ((await bucket.head(key)) === null) return false;
  await bucket.delete(key);
  return true;
}

export function resumeUpload(
  bucket: R2Bucket,
  key: string,
  uploadId: string,
): R2MultipartUpload {
  return bucket.resumeMultipartUpload(key, uploadId);
}

// r2 cannot make a complete conditional, so the key is checked just before it
// replaces is the http etag the start reported, or null for a new file
// a failed check aborts the upload, and r2 throws on a bad upload id or part list
export async function completeUpload(
  bucket: R2Bucket,
  key: string,
  uploadId: string,
  parts: R2UploadedPart[],
  replaces: string | null,
): Promise<{ expires: string | null } | "conflict" | "held" | "expired"> {
  const upload = resumeUpload(bucket, key, uploadId);
  let refused: "conflict" | "held" | null;
  if (replaces === null) {
    const taken = await takenBy(bucket, key);
    refused = taken === "taken" ? "conflict" : taken;
  } else {
    const current = await liveHead(bucket, key);
    refused = current?.httpEtag === replaces ? null : "conflict";
  }
  if (refused !== null) {
    await upload.abort();
    return refused;
  }
  const { expires } = timesOf(await upload.complete(parts));
  return isExpired(expires) ? "expired" : { expires };
}

// r2 is the only record of a file, so the listing reads its custom metadata
// expired objects included: the sweep and the tests need them
export async function listAllFiles(bucket: R2Bucket): Promise<StoredFile[]> {
  const files: StoredFile[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({
      include: ["customMetadata"],
      ...(cursor ? { cursor } : {}),
    });
    for (const object of page.objects) {
      files.push({ name: object.key, size: object.size, ...timesOf(object) });
    }
    if (!page.truncated) return files;
    cursor = page.cursor;
  }
}

export async function listLiveFiles(
  bucket: R2Bucket,
  now = Date.now(),
): Promise<StoredFile[]> {
  return (await listAllFiles(bucket)).filter(
    (file) => !isExpired(file.expires, now),
  );
}

// r2 deletes up to 1000 keys per call
export async function deleteExpiredFiles(
  bucket: R2Bucket,
  now = Date.now(),
): Promise<string[]> {
  const expired = (await listAllFiles(bucket))
    .filter((file) => isExpired(file.expires, now))
    .map((file) => file.name);
  for (let i = 0; i < expired.length; i += 1000) {
    await bucket.delete(expired.slice(i, i + 1000));
  }
  return expired;
}
