import type { LinkResponse } from "../shared/api-types";
import { randomSlug } from "../shared/random";
import { MIN_TTL_SECONDS } from "../shared/limits";
import { linkUrlError, slugError, ttlError } from "../shared/validate";
import { metadataString } from "../store/links";
import {
  expiresAt,
  json,
  jsonBody,
  keyGuard,
  optionalString,
  type WriteLog,
} from "./http";

export function linkUrl(origin: string, slug: string): string {
  return `${origin}/${encodeURIComponent(slug)}`;
}

function linkResponse(
  origin: string,
  slug: string,
  url: string,
  expires: string | null,
): LinkResponse {
  return { slug, url, short: linkUrl(origin, slug), expires };
}

// kv takes epoch seconds at least a minute out
// a stamp closer than that, carried across an edit, is pushed to the floor
// an unparseable stamp gets none, matching isExpired, which never expires it
function kvExpiration(expires: string): number | null {
  const at = Date.parse(expires);
  if (Number.isNaN(at)) return null;
  const floor = Math.ceil(Date.now() / 1000) + MIN_TTL_SECONDS;
  return Math.max(Math.ceil(at / 1000), floor);
}

// the url and times are mirrored into metadata, so listing needs no get per key
async function putLink(
  kv: KVNamespace,
  slug: string,
  url: string,
  created: string | null,
  expires: string | null,
): Promise<void> {
  const metadata: Record<string, string> = { url };
  if (created !== null) metadata.created = created;
  if (expires !== null) metadata.expires = expires;
  const expiration = expires === null ? null : kvExpiration(expires);
  await kv.put(
    slug,
    url,
    expiration === null ? { metadata } : { metadata, expiration },
  );
}

export async function handleCreateLink(
  request: Request,
  env: Cloudflare.Env,
  origin: string,
  log: WriteLog,
): Promise<Response> {
  const body = await jsonBody(request);
  if (body instanceof Response) return body;

  const { url, ttl } = body;
  if (typeof url !== "string") {
    return json({ error: "url must be an http(s) url" }, 400);
  }
  const urlError = linkUrlError(url);
  if (urlError) return json({ error: urlError }, 400);
  const badTtl = ttlError(ttl);
  if (badTtl) return json({ error: badTtl }, 400);
  const requested = optionalString(body, "slug");
  if (requested instanceof Response) return requested;

  const slug = requested || randomSlug();
  const error = slugError(slug);
  if (error) return json({ error }, 400);

  // best-effort collision guard: kv is eventually consistent, so a racing
  // create can still slip past this read
  if ((await env.LINKS.get(slug)) !== null) {
    return json({ error: `slug '${slug}' already exists` }, 409);
  }

  const expires = expiresAt(ttl as number | undefined) ?? null;
  await putLink(env.LINKS, slug, url, new Date().toISOString(), expires);
  log("link.create", slug);
  return json(linkResponse(origin, slug, url, expires), 201);
}

// partial update: omitted fields keep their current value
// a ttl sets a new expiry from now, and a ttl of null clears it
export async function handleEditLink(
  request: Request,
  env: Cloudflare.Env,
  slug: string,
  origin: string,
  log: WriteLog,
): Promise<Response> {
  const bad = keyGuard("slug", slug);
  if (bad) return bad;

  const body = await jsonBody(request);
  if (body instanceof Response) return body;

  const requestedSlug = optionalString(body, "slug");
  if (requestedSlug instanceof Response) return requestedSlug;
  const requestedUrl = optionalString(body, "url");
  if (requestedUrl instanceof Response) return requestedUrl;
  const { ttl } = body;
  const badTtl = ttl === null ? null : ttlError(ttl);
  if (badTtl) return json({ error: badTtl }, 400);
  if (
    requestedSlug === undefined &&
    requestedUrl === undefined &&
    ttl === undefined
  ) {
    return json({ error: "nothing to change: send slug, url or ttl" }, 400);
  }

  const current =
    await env.LINKS.getWithMetadata<Record<string, unknown>>(slug);
  if (current.value === null)
    return json({ error: `no such link: ${slug}` }, 404);

  const newSlug = requestedSlug ?? slug;
  const newUrl = requestedUrl ?? current.value;

  // only a new slug or url is being written, so a stored one that predates a
  // rule can still be edited around
  const error = newSlug !== slug ? slugError(newSlug) : null;
  if (error) return json({ error }, 400);
  const urlError = newUrl !== current.value ? linkUrlError(newUrl) : null;
  if (urlError) return json({ error: urlError }, 400);

  if (newSlug !== slug && (await env.LINKS.get(newSlug)) !== null) {
    return json({ error: `slug '${newSlug}' already exists` }, 409);
  }

  // an edit rewrites the whole metadata object
  // so the times are carried across, and never invented where there were none
  const created = metadataString(current.metadata, "created");
  const expires =
    ttl === undefined
      ? metadataString(current.metadata, "expires")
      : (expiresAt(ttl as number | null) ?? null);

  // write before delete: an interrupted rename leaves the link under both names
  // rather than neither
  await putLink(env.LINKS, newSlug, newUrl, created, expires);
  if (newSlug !== slug) await env.LINKS.delete(slug);

  if (newSlug === slug) log("link.edit", slug);
  else log("link.edit", newSlug, slug);
  return json(linkResponse(origin, newSlug, newUrl, expires));
}

export async function handleDeleteLink(
  env: Cloudflare.Env,
  slug: string,
  log: WriteLog,
): Promise<Response> {
  const bad = keyGuard("slug", slug);
  if (bad) return bad;
  // kv delete is idempotent, so check first or a typo reports success
  if ((await env.LINKS.get(slug)) === null) {
    return json({ error: `no such link: ${slug}` }, 404);
  }
  await env.LINKS.delete(slug);
  log("link.delete", slug);
  return new Response(null, { status: 204 });
}
