import { MAX_TTL_SECONDS, MIN_TTL_SECONDS } from "./limits";
import { randomSlug } from "./random";

const encoder = new TextEncoder();

// r2's own key limit
const MAX_FILE_NAME_BYTES = 1024;

// kv's own key limit, which the router checks too before a lookup
export const MAX_SLUG_BYTES = 512;

// a link mirrors its url into kv metadata beside two 24-character stamps
// json-escaped that is 82 bytes plus the url, and kv caps the whole object at 1024
const MAX_LINK_URL_BYTES = 940;

// multi-character names the router claims before a slug lookup
// single-letter prefixes need no entry: slugError reserves every single character
// 'robots.txt' is rejected by the url-safe allowlist as dotted
export const RESERVED = new Set(["api", "admin"]);

// shape only: rejects empty or containing '/'
export function keyError(label: string, key: string): string | null {
  if (!key) return `${label} may not be empty`;
  if (key.includes("/")) return `${label} may not contain '/'`;
  return null;
}

// the full rules for a slug being written
export function slugError(slug: string): string | null {
  const shape = keyError("slug", slug);
  if (shape) return shape;
  if (encoder.encode(slug).byteLength > MAX_SLUG_BYTES) {
    return `slug exceeds ${MAX_SLUG_BYTES} bytes`;
  }
  // alphanumerics plus '-' and '_': the url-safe set
  // keeps '.' and '..' out of the keyspace
  if (!/^[A-Za-z0-9_-]+$/.test(slug)) return `slug '${slug}' is not url-safe`;
  // single characters are reserved so each stays available
  // as a subdomain or top-level route
  if (slug.length === 1) return "single-character slugs are reserved";
  if (RESERVED.has(slug)) return `'${slug}' is reserved`;
  return null;
}

// the rules every stored file name meets, checked on reads and the file host too
// '.' '..' and longer dot runs resolve away as path segments, so unservable
export function fileNameError(name: string): string | null {
  const shape = keyError("file name", name);
  if (shape) return shape;
  if (encoder.encode(name).byteLength > MAX_FILE_NAME_BYTES) {
    return `file name exceeds ${MAX_FILE_NAME_BYTES} bytes`;
  }
  if (/^\.+$/.test(name)) return `'${name}' is reserved`;
  return null;
}

// exact keys a new file may not take: the router answers robots.txt on every host
// checked on the key, so a tokenized robots-xxxxxx.txt is fine
export const RESERVED_FILE_NAMES = new Set(["robots.txt"]);

// the full rules for a name a new file takes
// kept out of fileNameError so a file stored before them stays manageable
export function newFileNameError(name: string): string | null {
  const shape = fileNameError(name);
  if (shape) return shape;
  if (Array.from(name).some((char) => char < " " || char === "\x7f")) {
    return "file name may not contain a control character";
  }
  if (!name.isWellFormed()) return "file name must be well-formed unicode";
  return null;
}

export function ttlError(ttl: unknown): string | null {
  if (ttl === undefined) return null;
  if (
    typeof ttl !== "number" ||
    !Number.isInteger(ttl) ||
    ttl < MIN_TTL_SECONDS
  ) {
    return `ttl must be a whole number of seconds, at least ${MIN_TTL_SECONDS}`;
  }
  if (ttl > MAX_TTL_SECONDS) {
    return `ttl may not exceed ${MAX_TTL_SECONDS} seconds (ten years)`;
  }
  return null;
}

// shared with the router so what may be stored and served agree
export function validTarget(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}

// the full rules for a link target being written
export function linkUrlError(url: string): string | null {
  if (!validTarget(url)) return "url must be an http(s) url";
  if (encoder.encode(JSON.stringify(url)).byteLength > MAX_LINK_URL_BYTES) {
    return `url exceeds ${MAX_LINK_URL_BYTES} bytes`;
  }
  return null;
}

// the token goes before the extension so the key still sorts by name
// dot <= 0 covers extensionless names and dotfiles
export function tokenize(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return `${name}-${randomSlug()}`;
  return `${name.slice(0, dot)}-${randomSlug()}${name.slice(dot)}`;
}
