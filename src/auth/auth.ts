// verifies the access jwt, read from the cf-access-jwt-assertion header or the cf_authorization cookie
// a backstop for a request that bypasses access and reaches the worker directly
// the cookie transport is why the api origin/csrf check is load-bearing

export interface AccessConfig {
  jwksUrl: string;
  issuer: string;
  audience: string;
  fetcher?: typeof fetch;
  now?: () => number;
}

// token-controlled failures are ordinary invalid authentication and return null
// this error is reserved for failures in the verifier's own jwks dependency
// callers can fail closed without misreporting an outage as bad credentials
export class AccessUnavailableError extends Error {}

interface Jwk {
  kid?: unknown;
  kty?: unknown;
  n?: unknown;
  e?: unknown;
}

const SKEW = 60;
const JWKS_TTL = 3600;
// after a fetch, suppress rotation-refetches this long
// a flood of novel kids then collapses to at most one subrequest per window
// a genuine rotation past the cooldown still refetches
const JWKS_REFETCH_COOLDOWN = 10;

let cache: { url: string; keys: Jwk[]; fetchedAt: number } | null = null;

// test-only: the cache is module scope, so tests must be able to clear it
export function resetJwksCache(): void {
  cache = null;
}

export function readAccessToken(request: Request): string | null {
  const header = request.headers.get("cf-access-jwt-assertion");
  if (header) return header;

  const cookie = request.headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== "CF_Authorization") continue;
    const value = part.slice(eq + 1).trim();
    if (value) return value;
  }
  return null;
}

function decodeBase64Url(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) throw new Error("bad base64url");
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJson(segment: string): Record<string, unknown> {
  const value: unknown = JSON.parse(
    new TextDecoder().decode(decodeBase64Url(segment)),
  );
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("not a json object");
  }
  return value as Record<string, unknown>;
}

async function fetchJwks(config: AccessConfig): Promise<Jwk[]> {
  const fetcher = config.fetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(config.jwksUrl);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new AccessUnavailableError(`jwks request failed${detail}`);
  }
  if (!response.ok) {
    throw new AccessUnavailableError(
      `jwks request failed with status ${response.status}`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AccessUnavailableError("jwks response was not json");
  }
  const keys = (body as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) {
    throw new AccessUnavailableError("jwks response has no keys");
  }
  cache = {
    url: config.jwksUrl,
    keys: keys as Jwk[],
    fetchedAt: Date.now() / 1000,
  };
  return cache.keys;
}

async function keyFor(
  config: AccessConfig,
  kid: string,
): Promise<CryptoKey | null> {
  const now = Date.now() / 1000;
  const usable =
    cache && cache.url === config.jwksUrl && now - cache.fetchedAt < JWKS_TTL
      ? cache
      : null;

  let keys = usable ? usable.keys : await fetchJwks(config);
  // a null or non-object element must not throw here, keeping failures fail-closed
  let jwk = keys.find((k) => k && k.kid === kid);

  // unknown kid on a cached set means the keys may have rotated: refetch once
  // but not within the cooldown, so a burst of novel kids collapses to one refetch
  if (!jwk && usable && now - usable.fetchedAt >= JWKS_REFETCH_COOLDOWN) {
    keys = await fetchJwks(config);
    jwk = keys.find((k) => k && k.kid === kid);
  }
  if (!jwk) return null;
  if (
    jwk.kty !== "RSA" ||
    typeof jwk.n !== "string" ||
    typeof jwk.e !== "string"
  )
    return null;

  // rebuild the jwk rather than passing it through, so alg is pinned to RS256
  // regardless of what the jwks or the token header claims
  try {
    return await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    throw new AccessUnavailableError("jwks key could not be imported");
  }
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  if (Array.isArray(aud)) return aud.includes(expected);
  return false;
}

export async function verifyAccessJwt(
  token: string | null,
  config: AccessConfig,
): Promise<{ email: string } | null> {
  if (!token) return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerSegment, payloadSegment, signatureSegment] = parts;
  if (!headerSegment || !payloadSegment || !signatureSegment) return null;

  let header: Record<string, unknown>;
  try {
    header = decodeJson(headerSegment);
  } catch {
    return null;
  }
  if (header.alg !== "RS256") return null;
  if (typeof header.kid !== "string" || !header.kid) return null;

  // jwks dependency failures deliberately escape this function
  // everything below that token bytes can influence stays an ordinary rejection
  const key = await keyFor(config, header.kid);
  if (!key) return null;

  let payload: Record<string, unknown>;
  try {
    const signature = decodeBase64Url(signatureSegment);
    const signed = new TextEncoder().encode(
      `${headerSegment}.${payloadSegment}`,
    );
    const ok = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      key,
      signature,
      signed,
    );
    if (!ok) return null;

    payload = decodeJson(payloadSegment);
  } catch {
    return null;
  }

  if (!audienceMatches(payload.aud, config.audience)) return null;
  if (payload.iss !== config.issuer) return null;

  const now = config.now ? config.now() : Math.floor(Date.now() / 1000);
  const { exp, nbf, iat } = payload;
  if (typeof exp !== "number" || now > exp + SKEW) return null;
  if (nbf !== undefined && (typeof nbf !== "number" || nbf > now + SKEW))
    return null;
  if (iat !== undefined && (typeof iat !== "number" || iat > now + SKEW))
    return null;

  // a service-token jwt carries no email claim
  // access puts the client id in common_name instead so either identifies the caller
  const email =
    typeof payload.email === "string" && payload.email
      ? payload.email
      : typeof payload.common_name === "string" && payload.common_name
        ? payload.common_name
        : null;
  if (!email) return null;

  return { email };
}

export async function authenticate(
  request: Request,
  env: Cloudflare.Env,
): Promise<
  | { kind: "authenticated"; email: string }
  | { kind: "invalid" }
  | { kind: "unavailable" }
> {
  try {
    const identity = await verifyAccessJwt(readAccessToken(request), {
      jwksUrl: env.ACCESS_JWKS_URL,
      issuer: env.ACCESS_ISSUER,
      audience: env.ACCESS_AUD,
    });
    return identity
      ? { kind: "authenticated", email: identity.email }
      : { kind: "invalid" };
  } catch (error) {
    if (!(error instanceof AccessUnavailableError)) throw error;
    console.error(
      JSON.stringify({
        event: "access_verification_unavailable",
        error: error.message,
        method: request.method,
        path: new URL(request.url).pathname,
        ray: request.headers.get("cf-ray"),
      }),
    );
    return { kind: "unavailable" };
  }
}
