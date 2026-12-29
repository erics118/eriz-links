import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import {
  AccessUnavailableError,
  readAccessToken,
  resetJwksCache,
  verifyAccessJwt,
  type AccessConfig,
} from "../src/auth/auth";
import {
  b64url,
  jwksFetcher,
  makeKey,
  signJwt,
  unsignedJwt,
  type TestKey,
} from "./jwt";

const JWKS_URL = "https://access.test/cdn-cgi/access/certs";
const ISSUER = "https://access.test";
const AUDIENCE = "test-audience";
const NOW = 1_800_000_000;

let key: TestKey;
let otherKey: TestKey;

beforeAll(async () => {
  key = await makeKey("k1");
  // a second keypair that deliberately reuses k1's kid, so a token signed with
  // it passes kid lookup and can only be rejected by the signature check
  otherKey = await makeKey("k1");
});

beforeEach(() => {
  resetJwksCache();
});

// tests that drive the jwks cache clock opt into fake timers; restore here
afterEach(() => {
  vi.useRealTimers();
});

function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    aud: [AUDIENCE],
    iss: ISSUER,
    email: "owner@example.com",
    iat: NOW - 60,
    nbf: NOW - 60,
    exp: NOW + 3600,
    ...extra,
  };
}

function config(extra: Partial<AccessConfig> = {}): AccessConfig {
  return {
    jwksUrl: JWKS_URL,
    issuer: ISSUER,
    audience: AUDIENCE,
    now: () => NOW,
    fetcher: jwksFetcher(JWKS_URL, [key.jwk]).fetcher,
    ...extra,
  };
}

describe("readAccessToken", () => {
  it("reads the Cf-Access-Jwt-Assertion header", () => {
    const request = new Request("https://eriz.cc/admin", {
      headers: { "cf-access-jwt-assertion": "abc" },
    });
    expect(readAccessToken(request)).toBe("abc");
  });

  it("falls back to the CF_Authorization cookie", () => {
    const request = new Request("https://eriz.cc/admin", {
      headers: { cookie: "other=1; CF_Authorization=xyz; more=2" },
    });
    expect(readAccessToken(request)).toBe("xyz");
  });

  it("prefers the header over the cookie", () => {
    const request = new Request("https://eriz.cc/admin", {
      headers: {
        "cf-access-jwt-assertion": "header",
        cookie: "CF_Authorization=cookie",
      },
    });
    expect(readAccessToken(request)).toBe("header");
  });

  it("returns null with neither", () => {
    expect(readAccessToken(new Request("https://eriz.cc/admin"))).toBeNull();
  });

  it("does not match a cookie whose name merely ends in CF_Authorization", () => {
    const request = new Request("https://eriz.cc/admin", {
      headers: { cookie: "notCF_Authorization=xyz" },
    });
    expect(readAccessToken(request)).toBeNull();
  });
});

describe("verifyAccessJwt", () => {
  it("accepts a valid token and returns the email", async () => {
    const token = await signJwt(key, claims());
    expect(await verifyAccessJwt(token, config())).toEqual({
      email: "owner@example.com",
    });
  });

  it("rejects a missing token", async () => {
    expect(await verifyAccessJwt(null, config())).toBeNull();
    expect(await verifyAccessJwt("", config())).toBeNull();
  });

  // the aud check is the one that stops a token minted for a different access
  // app in the same account from working here
  it("rejects a token whose aud is a different access app", async () => {
    const token = await signJwt(key, claims({ aud: ["some-other-app-aud"] }));
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects a token with an empty aud array", async () => {
    const token = await signJwt(key, claims({ aud: [] }));
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects a token with no aud at all", async () => {
    const withoutAud = claims();
    delete withoutAud.aud;
    const token = await signJwt(key, withoutAud);
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("accepts when aud is an array containing the configured audience", async () => {
    const token = await signJwt(key, claims({ aud: ["other", AUDIENCE] }));
    expect(await verifyAccessJwt(token, config())).toEqual({
      email: "owner@example.com",
    });
  });

  it("rejects a token from a different issuer", async () => {
    const token = await signJwt(
      key,
      claims({ iss: "https://evil.cloudflareaccess.com" }),
    );
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects an expired token", async () => {
    const token = await signJwt(key, claims({ exp: NOW - 3600 }));
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects a token with no exp", async () => {
    const withoutExp = claims();
    delete withoutExp.exp;
    const token = await signJwt(key, withoutExp);
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("tolerates an expiry within the clock skew allowance", async () => {
    const token = await signJwt(key, claims({ exp: NOW - 30 }));
    expect(await verifyAccessJwt(token, config())).toEqual({
      email: "owner@example.com",
    });
  });

  it("accepts an expiry exactly at the skew boundary and rejects one past it", async () => {
    const atEdge = await signJwt(key, claims({ exp: NOW - 60 }));
    expect(await verifyAccessJwt(atEdge, config())).not.toBeNull();
    const past = await signJwt(key, claims({ exp: NOW - 61 }));
    expect(await verifyAccessJwt(past, config())).toBeNull();
  });

  it("tolerates a not-before within the clock skew allowance", async () => {
    const token = await signJwt(key, claims({ nbf: NOW + 30 }));
    expect(await verifyAccessJwt(token, config())).not.toBeNull();
  });

  it("rejects a token that is not valid yet", async () => {
    const token = await signJwt(key, claims({ nbf: NOW + 3600 }));
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects a token issued in the future", async () => {
    const token = await signJwt(key, claims({ iat: NOW + 3600 }));
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  // signature check: same kid, different private key
  it("rejects a token signed by a different key", async () => {
    const token = await signJwt(otherKey, claims());
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects a token whose payload was tampered with after signing", async () => {
    const token = await signJwt(key, claims());
    const [header, , signature] = token.split(".");
    const forged = b64url(
      JSON.stringify(claims({ email: "attacker@example.com" })),
    );
    expect(
      await verifyAccessJwt(`${header}.${forged}.${signature}`, config()),
    ).toBeNull();
  });

  it("rejects alg: none", async () => {
    const token = unsignedJwt(claims(), { alg: "none", kid: "k1" });
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects an HS256 header even when the rest is well formed", async () => {
    const token = await signJwt(key, claims(), { alg: "HS256" });
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects a token with no kid", async () => {
    const token = await signJwt(key, claims(), { kid: undefined });
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  it("rejects malformed tokens without throwing", async () => {
    for (const bad of [
      "",
      "abc",
      "a.b",
      "a.b.c.d",
      "...",
      "!!!.???.###",
      "a.b.c",
    ]) {
      expect(await verifyAccessJwt(bad, config())).toBeNull();
    }
  });

  it("rejects a token with neither an email nor a common_name claim", async () => {
    const withoutEmail = claims();
    delete withoutEmail.email;
    const token = await signJwt(key, withoutEmail);
    expect(await verifyAccessJwt(token, config())).toBeNull();
  });

  // a service token authenticates without an identity provider, so access sends
  // common_name (the client id) in place of email
  it("accepts a service-token jwt identified by common_name", async () => {
    const serviceClaims = claims({ common_name: "abc123.access" });
    delete serviceClaims.email;
    const token = await signJwt(key, serviceClaims);
    expect(await verifyAccessJwt(token, config())).toEqual({
      email: "abc123.access",
    });
  });

  it("reports the verifier as unavailable when the jwks fetch fails", async () => {
    const token = await signJwt(key, claims());
    const failing = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    await expect(
      verifyAccessJwt(token, config({ fetcher: failing })),
    ).rejects.toThrow(
      new AccessUnavailableError("jwks request failed: network down"),
    );
  });

  it("reports the verifier as unavailable when the jwks endpoint 500s", async () => {
    const token = await signJwt(key, claims());
    const failing = (async () =>
      new Response("nope", { status: 500 })) as unknown as typeof fetch;
    await expect(
      verifyAccessJwt(token, config({ fetcher: failing })),
    ).rejects.toThrow(
      new AccessUnavailableError("jwks request failed with status 500"),
    );
  });

  it("caches the jwks instead of fetching per request", async () => {
    const stub = jwksFetcher(JWKS_URL, [key.jwk]);
    const token = await signJwt(key, claims());

    expect(
      await verifyAccessJwt(token, config({ fetcher: stub.fetcher })),
    ).not.toBeNull();
    expect(
      await verifyAccessJwt(token, config({ fetcher: stub.fetcher })),
    ).not.toBeNull();
    expect(
      await verifyAccessJwt(token, config({ fetcher: stub.fetcher })),
    ).not.toBeNull();

    expect(stub.calls()).toBe(1);
  });

  it("refetches exactly once on an unknown kid, then rejects", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const stub = jwksFetcher(JWKS_URL, [key.jwk]);
    const good = await signJwt(key, claims());

    // prime the cache
    expect(
      await verifyAccessJwt(good, config({ fetcher: stub.fetcher })),
    ).not.toBeNull();
    expect(stub.calls()).toBe(1);

    // past the refetch cooldown, so the unknown kid still triggers a rotation retry
    vi.setSystemTime(20_000);
    const stranger = await makeKey("unknown-kid");
    const token = await signJwt(stranger, claims());

    expect(
      await verifyAccessJwt(token, config({ fetcher: stub.fetcher })),
    ).toBeNull();
    // exactly one refetch: 1 (prime) + 1 (rotation retry), and no more
    expect(stub.calls()).toBe(2);
  });

  it("refetches once the cached set passes its ttl", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const stub = jwksFetcher(JWKS_URL, [key.jwk]);
    const good = await signJwt(key, claims());
    await verifyAccessJwt(good, config({ fetcher: stub.fetcher }));

    vi.setSystemTime(3601_000);
    expect(
      await verifyAccessJwt(good, config({ fetcher: stub.fetcher })),
    ).not.toBeNull();
    expect(stub.calls()).toBe(2);
  });

  it("does not refetch an unknown kid inside the cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const stub = jwksFetcher(JWKS_URL, [key.jwk]);
    await verifyAccessJwt(
      await signJwt(key, claims()),
      config({ fetcher: stub.fetcher }),
    );

    vi.setSystemTime(5_000);
    const stranger = await makeKey("unknown-kid");
    expect(
      await verifyAccessJwt(
        await signJwt(stranger, claims()),
        config({ fetcher: stub.fetcher }),
      ),
    ).toBeNull();
    expect(stub.calls()).toBe(1);
  });

  it("reports the verifier as unavailable when a jwks key cannot be imported", async () => {
    const bad = { kty: "RSA", kid: "k1", n: "!!", e: "AQAB" };
    const token = await signJwt(key, claims());
    await expect(
      verifyAccessJwt(
        token,
        config({ fetcher: jwksFetcher(JWKS_URL, [bad]).fetcher }),
      ),
    ).rejects.toThrow(
      new AccessUnavailableError("jwks key could not be imported"),
    );
  });

  it("collapses a burst of unknown kids to one refetch within the cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const stub = jwksFetcher(JWKS_URL, [key.jwk]);
    const good = await signJwt(key, claims());

    expect(
      await verifyAccessJwt(good, config({ fetcher: stub.fetcher })),
    ).not.toBeNull();
    expect(stub.calls()).toBe(1);

    // past the cooldown so the first unknown kid may refetch, the second may not
    vi.setSystemTime(20_000);
    const a = await signJwt(await makeKey("unknown-a"), claims());
    const b = await signJwt(await makeKey("unknown-b"), claims());

    expect(
      await verifyAccessJwt(a, config({ fetcher: stub.fetcher })),
    ).toBeNull();
    expect(
      await verifyAccessJwt(b, config({ fetcher: stub.fetcher })),
    ).toBeNull();
    // both unknown-kid verifications collapse to a single refetch
    expect(stub.calls()).toBe(2);
  });

  it("picks up a rotated key on the refetch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const stub = jwksFetcher(JWKS_URL, [key.jwk]);
    const good = await signJwt(key, claims());
    expect(
      await verifyAccessJwt(good, config({ fetcher: stub.fetcher })),
    ).not.toBeNull();

    const rotated = await makeKey("k2");
    stub.setKeys([rotated.jwk]);

    // past the cooldown, so a genuine rotation still refetches
    vi.setSystemTime(20_000);
    const token = await signJwt(rotated, claims());
    expect(
      await verifyAccessJwt(token, config({ fetcher: stub.fetcher })),
    ).toEqual({
      email: "owner@example.com",
    });
    expect(stub.calls()).toBe(2);
  });

  // a null element must be skipped, not throw a typeerror that escapes as a 500
  it("tolerates a null element in the jwks array", async () => {
    const stub = jwksFetcher(JWKS_URL, [
      null as unknown as JsonWebKey,
      key.jwk,
    ]);
    const token = await signJwt(key, claims());
    expect(
      await verifyAccessJwt(token, config({ fetcher: stub.fetcher })),
    ).toEqual({ email: "owner@example.com" });
  });

  it("rejects a non-RSA jwk for the matching kid", async () => {
    const stub = jwksFetcher(JWKS_URL, [
      { kty: "oct", kid: "k1", k: "AAAA" } as JsonWebKey,
    ]);
    const token = await signJwt(key, claims());
    expect(
      await verifyAccessJwt(token, config({ fetcher: stub.fetcher })),
    ).toBeNull();
  });
});
