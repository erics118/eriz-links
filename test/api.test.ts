import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import { get, env, resetStorage } from "./helpers";
import { resetJwksCache } from "../src/auth/auth";
import { listAllFiles } from "../src/store/files";
import { streamInto } from "../src/api/http";
import { assertInlinable } from "../src/shared/html";
import type { ListResponse } from "../src/shared/api-types";
import { MAX_UPLOAD_BYTES, PART_BYTES } from "../src/shared/limits";
import {
  jwksFetcher,
  makeKey,
  signJwt,
  unsignedJwt,
  type TestKey,
} from "./jwt";

// must match the bindings in vitest.config.ts
const JWKS_URL = "https://access.test/cdn-cgi/access/certs";
const ISSUER = "https://access.test";
const AUDIENCE = "test-audience";
const EMAIL = "owner@example.com";
// a creation time the api stamped itself, matched by shape: expect.any is
// untyped, so it needs a typed home before it can go in an object literal
const ANY_ISO = expect.any(String) as unknown as string;

let key: TestKey;
let token: string;
let wrongAudToken: string;
let realFetch: typeof fetch;

function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: [AUDIENCE],
    iss: ISSUER,
    email: EMAIL,
    iat: now - 60,
    nbf: now - 60,
    exp: now + 3600,
    ...extra,
  };
}

beforeAll(async () => {
  key = await makeKey("k1");
  token = await signJwt(key, claims());
  // correctly signed, but minted for a different access app
  wrongAudToken = await signJwt(key, claims({ aud: ["another-app-aud"] }));
});

beforeEach(async () => {
  // storage persists across tests in this pool, so start each one empty
  await resetStorage();
  resetJwksCache();
  // the worker builds its own AccessConfig from env, so the only injection
  // point is the global fetch. stubbing it also guarantees no test escapes to
  // the network.
  realFetch = globalThis.fetch;
  globalThis.fetch = jwksFetcher(JWKS_URL, [key.jwk]).fetcher;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function auth(init: RequestInit = {}, jwt: string | null = token): RequestInit {
  const headers = new Headers(init.headers);
  if (jwt !== null) headers.set("cf-access-jwt-assertion", jwt);
  return { ...init, headers };
}

// workerd does not derive content-length from an in-process Request body the
// way a real client does, so a test that wants the header present must set it
function postSized(
  path: string,
  query: string,
  body: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  return get(
    `https://eriz.cc/api/${path}${query}`,
    auth({
      method: "POST",
      headers: {
        "content-length": String(new TextEncoder().encode(body).length),
        ...extra,
      },
      body,
    }),
  );
}

function upload(
  query: string,
  body: string,
  extra: Record<string, string> = {},
): Promise<Response> {
  return postSized("files", query, body, extra);
}

// the stored name is only known from the response once a token is added
async function uploaded(
  query: string,
  body: string,
): Promise<{ name: string; url: string }> {
  const response = await upload(query, body);
  expect(response.status).toBe(201);
  return response.json<{ name: string; url: string }>();
}

function patchJson(
  resourcePath: string,
  body: unknown,
  jwt: string | null = token,
  extra: Record<string, string> = {},
): Promise<Response> {
  return get(
    `https://eriz.cc/api/${resourcePath}`,
    auth(
      {
        method: "PATCH",
        headers: { "content-type": "application/json", ...extra },
        body: JSON.stringify(body),
      },
      jwt,
    ),
  );
}

function postLink(
  body: unknown,
  jwt: string | null = token,
): Promise<Response> {
  return get(
    "https://eriz.cc/api/links",
    auth(
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      jwt,
    ),
  );
}

function putFile(
  name: string,
  body: string,
  query = "",
  extra: Record<string, string> = {},
): Promise<Response> {
  return get(
    `https://eriz.cc/api/files/${encodeURIComponent(name)}${query}`,
    auth({
      method: "PUT",
      headers: {
        "content-length": String(new TextEncoder().encode(body).length),
        ...extra,
      },
      body,
    }),
  );
}

describe("auth gate on /api and /admin", () => {
  // every endpoint must reject on its own, not merely because access blocked it
  const endpoints: [string, string, RequestInit?][] = [
    ["GET", "https://eriz.cc/api/list"],
    [
      "POST",
      "https://eriz.cc/api/links",
      { body: '{"url":"https://example.com"}' },
    ],
    ["DELETE", "https://eriz.cc/api/links/whatever"],
    ["POST", "https://eriz.cc/api/files?name=x.txt", { body: "bytes" }],
    ["DELETE", "https://eriz.cc/api/files/x.txt"],
    ["GET", "https://eriz.cc/api/files/x.txt"],
    ["PUT", "https://eriz.cc/api/files/x.txt", { body: "bytes" }],
    ["POST", "https://eriz.cc/api/uploads?name=x.bin"],
    ["GET", "https://eriz.cc/api/unknown"],
    ["GET", "https://eriz.cc/admin"],
  ];

  for (const [method, url, init] of endpoints) {
    it(`403s ${method} ${new URL(url).pathname} with no token`, async () => {
      const response = await get(url, { ...init, method });
      expect(response.status).toBe(403);
    });

    it(`403s ${method} ${new URL(url).pathname} with a garbage token`, async () => {
      const response = await get(url, auth({ ...init, method }, "not-a-jwt"));
      expect(response.status).toBe(403);
    });

    it(`403s ${method} ${new URL(url).pathname} with a token for another access app`, async () => {
      const response = await get(url, auth({ ...init, method }, wrongAudToken));
      expect(response.status).toBe(403);
    });

    it(`403s ${method} ${new URL(url).pathname} with an alg:none token`, async () => {
      const forged = unsignedJwt(claims(), { alg: "none", kid: "k1" });
      const response = await get(url, auth({ ...init, method }, forged));
      expect(response.status).toBe(403);
    });
  }

  // a json 403 lands in firefox's json viewer, whose document is not this
  // origin, so the auth cookie cannot be set from its console
  it("serves the /admin 403 as text, not json", async () => {
    const response = await get("https://eriz.cc/admin");
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toMatch(/text\/plain/);
  });

  it("keeps the /api 403 as json, which the cli parses", async () => {
    const response = await get("https://eriz.cc/api/list");
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toMatch(/application\/json/);
    expect(await response.json<{ error: string }>()).toEqual({
      error: "forbidden",
    });
  });

  it("accepts the token from the CF_Authorization cookie", async () => {
    const response = await get("https://eriz.cc/api/list", {
      headers: { cookie: `CF_Authorization=${token}` },
    });
    expect(response.status).toBe(200);
  });

  it("does not write anything when the token is rejected", async () => {
    await get(
      "https://eriz.cc/api/links",
      auth(
        {
          method: "POST",
          body: JSON.stringify({ url: "https://example.com", slug: "nowrite" }),
        },
        wrongAudToken,
      ),
    );
    expect(await env.LINKS.get("nowrite")).toBeNull();
  });

  it("503s and logs safely when the jwks dependency is unavailable", async () => {
    globalThis.fetch = async () => new Response("nope", { status: 500 });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const api = await get("https://eriz.cc/api/list", auth());
      expect(api.status).toBe(503);
      expect(await api.json()).toEqual({
        error: "authentication unavailable",
      });

      const admin = await get("https://eriz.cc/admin", auth());
      expect(admin.status).toBe(503);
      expect(await admin.text()).toBe("authentication unavailable\n");

      expect(log).toHaveBeenCalledTimes(2);
      const entries = log.mock.calls.map(([message]) => {
        if (typeof message !== "string")
          throw new Error("log was not a string");
        return JSON.parse(message) as unknown;
      });
      expect(entries).toEqual([
        {
          event: "access_verification_unavailable",
          error: "jwks request failed with status 500",
          method: "GET",
          path: "/api/list",
          ray: null,
        },
        {
          event: "access_verification_unavailable",
          error: "jwks request failed with status 500",
          method: "GET",
          path: "/admin",
          ray: null,
        },
      ]);
      expect(log.mock.calls.flat().join(" ")).not.toContain(token);
    } finally {
      log.mockRestore();
    }
  });
});

describe("api caching", () => {
  it("forbids any cache from storing a management read", async () => {
    await env.FILES.put("cached.txt", "x");
    for (const path of ["list", "files/cached.txt"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await get(
          `https://eriz.cc/api/${path}`,
          auth({ method }),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
      }
    }
  });

  it("forbids it on an error and an auth rejection too", async () => {
    for (const response of [
      await get("https://eriz.cc/api/files/none.txt", auth()),
      await get("https://eriz.cc/api/list"),
    ]) {
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });
});

describe("GET /api/list", () => {
  it("lists links and files in the shape the dashboard expects", async () => {
    // through the api, so the listing sees the metadata mirror it reads from
    await postLink({ url: "https://example.com/one", slug: "listed" });
    await env.FILES.put("listed.txt", "bytes");

    const response = await get("https://eriz.cc/api/list", auth());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/application\/json/);

    const body = await response.json<{
      links: { slug: string; url: string; created: string | null }[];
      files: { name: string; created: string }[];
    }>();
    expect(body.links).toContainEqual({
      slug: "listed",
      url: "https://example.com/one",
      short: "https://eriz.cc/listed",
      created: ANY_ISO,
      expires: null,
    });
    expect(body.files).toContainEqual({
      name: "listed.txt",
      url: "https://f.eriz.cc/listed.txt",
      size: 5,
      created: ANY_ISO,
      expires: null,
    });
  });

  it("mirrors the target and a creation time into kv metadata on create", async () => {
    await postLink({ url: "https://example.com/meta", slug: "metaslug" });

    const { keys } = await env.LINKS.list();
    expect(keys.find((k) => k.name === "metaslug")?.metadata).toEqual({
      url: "https://example.com/meta",
      created: ANY_ISO,
    });
  });

  // the listing sorts on it and the page renders it, so a value neither can
  // read back would break both
  it("stores the creation time as an iso string", async () => {
    await postLink({ url: "https://example.com/iso", slug: "isoslug" });

    const { keys } = await env.LINKS.list<{ created?: string }>();
    const created = keys.find((k) => k.name === "isoslug")?.metadata?.created;
    expect(created).toBe(new Date(created ?? "").toISOString());
  });

  it("orders links newest first, with undated ones last", async () => {
    const put = (slug: string, created?: string) =>
      env.LINKS.put(slug, `https://example.com/${slug}`, {
        metadata: {
          url: `https://example.com/${slug}`,
          ...(created ? { created } : {}),
        },
      });
    // written out of order, so the listing cannot be passing by accident
    await put("older", "2024-01-01T00:00:00.000Z");
    await put("undated");
    await put("newer", "2025-01-01T00:00:00.000Z");

    const body = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<{ links: { slug: string }[] }>();
    expect(body.links.map((l) => l.slug)).toEqual([
      "newer",
      "older",
      "undated",
    ]);
  });

  // value and metadata deliberately disagree, so the reported url is proof of
  // which one listing actually read
  it("lists the target from metadata rather than reading the value back", async () => {
    await env.LINKS.put("metaslug", "https://example.com/value", {
      metadata: { url: "https://example.com/metadata" },
    });

    const body = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<{
      links: { slug: string; url: string; created: string | null }[];
    }>();
    expect(body.links).toContainEqual({
      slug: "metaslug",
      url: "https://example.com/metadata",
      short: "https://eriz.cc/metaslug",
      created: null,
      expires: null,
    });
  });

  // the metadata mirror is the only source for the listing: a key written
  // without it is not a link the dashboard knows how to show
  it("skips a link stored without metadata rather than reading it back", async () => {
    await env.LINKS.put("nometa", "https://example.com/nometa");

    const body = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<{
      links: { slug: string; url: string }[];
    }>();
    expect(body.links.map((l) => l.slug)).not.toContain("nometa");
  });

  it("returns the caller's identity, which is how the page shows it", async () => {
    const body = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<{
      email: string;
    }>();
    expect(body.email).toBe(EMAIL);
  });

  // json, not html: no escaping to get wrong on the way to textContent
  it("returns a hostile identity verbatim in json", async () => {
    const evil = '<img src=x onerror=alert(1)>"&';
    const jwt = await signJwt(key, claims({ email: evil }));

    const response = await get("https://eriz.cc/api/list", auth({}, jwt));
    expect(response.headers.get("content-type")).toMatch(/application\/json/);
    expect((await response.json<{ email: string }>()).email).toBe(evil);
  });

  // multi-segment keys cannot be reached as links, so they are not links
  it("does not list a multi-segment kv key as a link", async () => {
    await env.LINKS.put("a/leak.txt", "https://example.com/leak");

    const body = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<{
      files: { name: string }[];
      links: { slug: string }[];
    }>();
    expect(body.links.map((l) => l.slug)).not.toContain("a/leak.txt");
    expect(body.files.map((f) => f.name)).not.toContain("a/leak.txt");
  });

  it("pages through more than one r2 list page", async () => {
    // r2 caps list() at 1000 objects per page, so truncation needs 1001
    await Promise.all(
      Array.from({ length: 1001 }, (_, i) =>
        env.FILES.put(`page-${String(i).padStart(4, "0")}.txt`, "b"),
      ),
    );

    const body = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<{
      files: { name: string }[];
    }>();
    const paged = body.files.filter((f) => f.name.startsWith("page-"));
    expect(paged.length).toBe(1001);
    // the last key sorts past the first page, so a non-looping impl would drop it
    expect(paged.map((f) => f.name)).toContain("page-1000.txt");
    // writing 1001 objects one at a time is the irreducible cost of proving
    // truncation, and it does not fit vitest's 5s default on ci, which runs
    // roughly an order of magnitude slower than a laptop
  }, 30_000);

  it("405s a POST to /api/list", async () => {
    const response = await get(
      "https://eriz.cc/api/list",
      auth({ method: "POST" }),
    );
    expect(response.status).toBe(405);
  });
});

describe("POST /api/links", () => {
  it("creates a link with an explicit slug and returns 201", async () => {
    const response = await postLink({
      url: "https://example.com/target",
      slug: "mine",
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      slug: "mine",
      url: "https://example.com/target",
      short: "https://eriz.cc/mine",
      expires: null,
    });
    expect(await env.LINKS.get("mine")).toBe("https://example.com/target");
  });

  it("the created link is immediately live as a 302 for anonymous visitors", async () => {
    await postLink({ url: "https://example.com/live", slug: "livelink" });

    const response = await get("https://eriz.cc/livelink");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/live");
  });

  it("generates a 6-character slug without look-alike characters", async () => {
    const response = await postLink({ url: "https://example.com/rand" });
    expect(response.status).toBe(201);
    const { slug } = await response.json<{ slug: string }>();
    expect(slug).toMatch(/^[2-9a-km-zA-HJ-NP-Z]{6}$/);
    expect(await env.LINKS.get(slug)).toBe("https://example.com/rand");
  });

  it("400s a url that is not http(s)", async () => {
    for (const url of [
      "javascript:alert(1)",
      "not a url",
      "ftp://example.com",
      "",
      42,
    ]) {
      const response = await postLink({ url });
      expect(response.status).toBe(400);
    }
  });

  it("400s a slug containing a slash", async () => {
    const response = await postLink({
      url: "https://example.com",
      slug: "a/b",
    });
    expect(response.status).toBe(400);
    expect(await env.LINKS.get("a/b")).toBeNull();
  });

  it("400s a slug that is not url-safe", async () => {
    // a(b) and a'b are valid url path chars but the allowlist bars them
    for (const slug of ["a b", "a?b", "a#b", "hé", "a(b)", "a'b"]) {
      const response = await postLink({ url: "https://example.com", slug });
      expect(response.status).toBe(400);
    }
  });

  it("400s a slug containing a dot", async () => {
    for (const slug of ["a.b", "notes.txt", ".hidden", "v1.2"]) {
      const response = await postLink({ url: "https://example.com", slug });
      expect(response.status).toBe(400);
      expect(await env.LINKS.get(slug)).toBeNull();
    }
  });

  // kv rejects these as key names outright, so without the dot rule they got
  // past validation and threw inside LINKS.get instead of returning a 400.
  // asserted without a get(), since that is the call that throws.
  it("400s '.' and '..' rather than letting kv throw", async () => {
    for (const slug of [".", ".."]) {
      const response = await postLink({ url: "https://example.com", slug });
      expect(response.status).toBe(400);
    }
  });

  // robots.txt is not in RESERVED: the dot rule already rejects it, and this
  // asserts the outcome rather than which rule produced it
  it("400s every slug the router would shadow", async () => {
    for (const slug of ["f", "robots.txt", "api", "admin"]) {
      const response = await postLink({ url: "https://example.com", slug });
      expect(response.status).toBe(400);
      expect(await env.LINKS.get(slug)).toBeNull();
    }
  });

  // held back so any single character can still become a subdomain or route
  it("400s every single-character slug", async () => {
    for (const slug of ["a", "z", "0", "9", "_", "-"]) {
      const response = await postLink({ url: "https://example.com", slug });
      expect(response.status).toBe(400);
      expect(await env.LINKS.get(slug)).toBeNull();
    }
  });

  it("400s a body that is not json", async () => {
    const response = await get(
      "https://eriz.cc/api/links",
      auth({ method: "POST", body: "<not json>" }),
    );
    expect(response.status).toBe(400);
  });

  it("409s an existing slug and leaves the old target intact", async () => {
    await postLink({ url: "https://example.com/first", slug: "dupe" });

    const response = await postLink({
      url: "https://example.com/second",
      slug: "dupe",
    });
    expect(response.status).toBe(409);
    expect(await env.LINKS.get("dupe")).toBe("https://example.com/first");
  });

  // force is gone: retargeting an existing link is PATCH's job
  it("409s even when the retired force flag is sent", async () => {
    await postLink({ url: "https://example.com/first", slug: "forced" });

    const response = await postLink({
      url: "https://example.com/second",
      slug: "forced",
      force: true,
    });
    expect(response.status).toBe(409);
    expect(await env.LINKS.get("forced")).toBe("https://example.com/first");
  });
});

describe("PATCH /api/links/<slug>", () => {
  function patchLink(
    slug: string,
    body: unknown,
    jwt: string | null = token,
  ): Promise<Response> {
    return patchJson(`links/${encodeURIComponent(slug)}`, body, jwt);
  }

  it("retargets a link, keeping the slug", async () => {
    await env.LINKS.put("keep", "https://example.com/old", {
      metadata: { url: "https://example.com/old" },
    });

    const response = await patchLink("keep", {
      url: "https://example.com/new",
    });
    expect(response.status).toBe(200);
    expect(await response.json<{ slug: string; url: string }>()).toEqual({
      slug: "keep",
      url: "https://example.com/new",
      short: "https://eriz.cc/keep",
      expires: null,
    });
    expect(await env.LINKS.get("keep")).toBe("https://example.com/new");
  });

  // the listing reads targets from metadata, so an edit that misses it would
  // show a stale url
  it("updates the metadata mirror, not just the value", async () => {
    await env.LINKS.put("mirror", "https://example.com/old", {
      metadata: { url: "https://example.com/old" },
    });
    await patchLink("mirror", { url: "https://example.com/new" });

    const { keys } = await env.LINKS.list();
    expect(keys.find((k) => k.name === "mirror")?.metadata).toEqual({
      url: "https://example.com/new",
    });
  });

  // an edit rewrites the whole metadata object, so a creation time that is not
  // carried across it is lost on the first edit
  it("carries the creation time across an edit", async () => {
    await env.LINKS.put("dated", "https://example.com/old", {
      metadata: {
        url: "https://example.com/old",
        created: "2024-01-01T00:00:00.000Z",
      },
    });
    await patchLink("dated", { slug: "moved", url: "https://example.com/new" });

    const { keys } = await env.LINKS.list();
    expect(keys.find((k) => k.name === "moved")?.metadata).toEqual({
      url: "https://example.com/new",
      created: "2024-01-01T00:00:00.000Z",
    });
  });

  it("invents no creation time when editing a link written without one", async () => {
    await env.LINKS.put("undated", "https://example.com/old", {
      metadata: { url: "https://example.com/old" },
    });
    await patchLink("undated", { url: "https://example.com/new" });

    const { keys } = await env.LINKS.list();
    expect(keys.find((k) => k.name === "undated")?.metadata).toEqual({
      url: "https://example.com/new",
    });
  });

  it("renames a slug and stops serving the old one", async () => {
    await env.LINKS.put("before", "https://example.com/t", {
      metadata: { url: "https://example.com/t" },
    });

    const response = await patchLink("before", { slug: "after" });
    expect(response.status).toBe(200);
    expect(await env.LINKS.get("after")).toBe("https://example.com/t");
    expect(await env.LINKS.get("before")).toBeNull();

    // a move, not a copy: the old slug falls through to the portfolio
    const old = await get("https://eriz.cc/before");
    expect(old.headers.get("location")).toBe("https://ericzshen.com/");
    const renamed = await get("https://eriz.cc/after");
    expect(renamed.headers.get("location")).toBe("https://example.com/t");
  });

  it("changes slug and url together", async () => {
    await env.LINKS.put("both", "https://example.com/a", {
      metadata: { url: "https://example.com/a" },
    });

    const response = await patchLink("both", {
      slug: "both2",
      url: "https://example.com/b",
    });
    expect(response.status).toBe(200);
    expect(await env.LINKS.get("both2")).toBe("https://example.com/b");
    expect(await env.LINKS.get("both")).toBeNull();
  });

  it("409s a slug that already exists and leaves both intact", async () => {
    await env.LINKS.put("src", "https://example.com/src");
    await env.LINKS.put("dst", "https://example.com/dst");

    const response = await patchLink("src", { slug: "dst" });
    expect(response.status).toBe(409);
    expect(await env.LINKS.get("src")).toBe("https://example.com/src");
    expect(await env.LINKS.get("dst")).toBe("https://example.com/dst");
  });

  it("renaming to the same slug is allowed, not a conflict", async () => {
    await env.LINKS.put("same", "https://example.com/x");

    const response = await patchLink("same", { slug: "same" });
    expect(response.status).toBe(200);
    expect(await env.LINKS.get("same")).toBe("https://example.com/x");
  });

  it("404s a link that does not exist and creates nothing", async () => {
    const response = await patchLink("ghost", {
      url: "https://example.com/nope",
    });
    expect(response.status).toBe(404);
    expect(await env.LINKS.get("ghost")).toBeNull();
  });

  it("400s an empty body, rather than silently succeeding", async () => {
    await env.LINKS.put("nochange", "https://example.com/x");
    const response = await patchLink("nochange", {});
    expect(response.status).toBe(400);
  });

  it("400s a url that is not http(s) and leaves the target alone", async () => {
    await env.LINKS.put("guard", "https://example.com/safe");

    for (const url of ["javascript:alert(1)", "not a url", "ftp://x.com", 42]) {
      const response = await patchLink("guard", { url });
      expect(response.status).toBe(400);
    }
    expect(await env.LINKS.get("guard")).toBe("https://example.com/safe");
  });

  it("400s every reserved slug as a rename target", async () => {
    await env.LINKS.put("movable", "https://example.com/x");

    for (const slug of ["f", "robots.txt", "api", "admin"]) {
      const response = await patchLink("movable", { slug });
      expect(response.status).toBe(400);
      expect(await env.LINKS.get("movable")).toBe("https://example.com/x");
    }
  });

  it("400s a rename to a single-character slug", async () => {
    await env.LINKS.put("shrinkable", "https://example.com/x");

    for (const slug of ["a", "9", "-"]) {
      const response = await patchLink("shrinkable", { slug });
      expect(response.status).toBe(400);
      expect(await env.LINKS.get("shrinkable")).toBe("https://example.com/x");
    }
  });

  it("400s a rename to a slug that is not url-safe or has a slash", async () => {
    await env.LINKS.put("safe", "https://example.com/x");

    for (const slug of ["a/b", "has space", "", "hash#tag"]) {
      const response = await patchLink("safe", { slug });
      expect(response.status).toBe(400);
    }
    expect(await env.LINKS.get("safe")).toBe("https://example.com/x");
  });

  it("400s a rename to a slug containing a dot", async () => {
    await env.LINKS.put("dotted", "https://example.com/x");

    for (const slug of ["a.b", "notes.txt", ".", ".."]) {
      const response = await patchLink("dotted", { slug });
      expect(response.status).toBe(400);
    }
    expect(await env.LINKS.get("dotted")).toBe("https://example.com/x");
  });

  // the rule guards writes only. keys stored before it still resolve, so no
  // existing link breaks, and they can be renamed to a clean slug.
  it("still resolves a dotted slug stored before the rule", async () => {
    await env.LINKS.put("dotlegacy.txt", "https://example.com/legacy");

    const response = await get("https://eriz.cc/dotlegacy.txt");
    expect(response.headers.get("location")).toBe("https://example.com/legacy");
  });

  it("retargets a dotted slug stored before the rule in place", async () => {
    await env.LINKS.put("dotkeep.txt", "https://example.com/x", {
      metadata: { url: "https://example.com/x" },
    });

    const response = await patchLink("dotkeep.txt", {
      url: "https://example.com/y",
    });
    expect(response.status).toBe(200);
    expect(await env.LINKS.get("dotkeep.txt")).toBe("https://example.com/y");
  });

  it("lets a dotted slug be renamed to a clean one", async () => {
    await env.LINKS.put("dotold.txt", "https://example.com/x", {
      metadata: { url: "https://example.com/x" },
    });

    const response = await patchLink("dotold.txt", { slug: "dotnew" });
    expect(response.status).toBe(200);
    expect(await env.LINKS.get("dotnew")).toBe("https://example.com/x");
    expect(await env.LINKS.get("dotold.txt")).toBeNull();
  });

  it("403s a cross-origin PATCH and changes nothing", async () => {
    await env.LINKS.put("csrf", "https://example.com/orig");

    const response = await patchJson(
      "links/csrf",
      { url: "https://evil.example/pwned" },
      token,
      { origin: "https://evil.example" },
    );
    expect(response.status).toBe(403);
    expect(await env.LINKS.get("csrf")).toBe("https://example.com/orig");
  });

  it("403s a PATCH with no token", async () => {
    await env.LINKS.put("noauth", "https://example.com/orig");
    const response = await patchLink(
      "noauth",
      { url: "https://evil.example" },
      null,
    );
    expect(response.status).toBe(403);
    expect(await env.LINKS.get("noauth")).toBe("https://example.com/orig");
  });
});

describe("DELETE /api/links/<slug>", () => {
  it("deletes a link and returns 204", async () => {
    await env.LINKS.put("goner", "https://example.com/gone");

    const response = await get(
      "https://eriz.cc/api/links/goner",
      auth({ method: "DELETE" }),
    );
    expect(response.status).toBe(204);
    expect(await env.LINKS.get("goner")).toBeNull();

    const visit = await get("https://eriz.cc/goner");
    expect(visit.headers.get("location")).toBe("https://ericzshen.com/");
  });

  // kv delete is idempotent, so without an existence check a typo looks like success
  it("404s a slug that does not exist", async () => {
    const response = await get(
      "https://eriz.cc/api/links/never-existed",
      auth({ method: "DELETE" }),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "no such link: never-existed",
    });
  });

  it("400s an encoded slash rather than deleting a multi-segment key", async () => {
    await env.LINKS.put("a/protected.txt", "https://example.com/keep");

    const response = await get(
      "https://eriz.cc/api/links/a%2Fprotected.txt",
      auth({ method: "DELETE" }),
    );
    expect(response.status).toBe(400);
    expect(await env.LINKS.get("a/protected.txt")).toBe(
      "https://example.com/keep",
    );
  });
});

describe("POST /api/files", () => {
  it("stores the object and sets the content type from the extension", async () => {
    const response = await upload("?name=shot.png&exact=1", "fake png bytes");

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      name: "shot.png",
      url: "https://f.eriz.cc/shot.png",
      expires: null,
    });

    const object = await env.FILES.get("shot.png");
    expect(object).not.toBeNull();
    expect(object!.httpMetadata?.contentType).toBe("image/png");
  });

  it("falls back to octet-stream for an unknown extension", async () => {
    const { name } = await uploaded("?name=thing.weird", "bytes");
    const object = await env.FILES.get(name);
    expect(object!.httpMetadata?.contentType).toBe("application/octet-stream");
  });

  // a name with nothing before the dot is not an extension. reachable only with
  // exact, since the token appended otherwise already defeats the lookup
  it.each(["html", "svg", ".png"])(
    "does not read '%s' as its own extension",
    async (name) => {
      const stored = await uploaded(
        `?name=${encodeURIComponent(name)}&exact`,
        "bytes",
      );
      const object = await env.FILES.get(stored.name);
      expect(object!.httpMetadata?.contentType).toBe(
        "application/octet-stream",
      );
    },
  );

  it("the uploaded file is immediately served at /f/ to anonymous visitors", async () => {
    const { name } = await uploaded("?name=served.txt", "file contents");

    const response = await get(`https://f.eriz.cc/${encodeURIComponent(name)}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(await response.text()).toBe("file contents");
  });

  it("appends a random base62 token by default and stores the object under it", async () => {
    const { name, url } = await uploaded("?name=transcript.pdf", "pdf bytes");

    expect(name).toMatch(/^transcript-[0-9A-Za-z]{6}\.pdf$/);
    expect(await env.FILES.get(name)).not.toBeNull();
    // the guessable name must not be what got stored
    expect(await env.FILES.get("transcript.pdf")).toBeNull();
    expect(url).toBe(`https://f.eriz.cc/${encodeURIComponent(name)}`);

    // the token lands before the extension, so the mime table still resolves
    const object = await env.FILES.get(name);
    expect(object!.httpMetadata?.contentType).toBe("application/pdf");
  });

  it("appends the token at the end when there is no extension to keep", async () => {
    const { name } = await uploaded("?name=Makefile", "bytes");
    expect(name).toMatch(/^Makefile-[0-9A-Za-z]{6}$/);

    // a leading dot is the whole name, not an extension
    const dotfile = await uploaded("?name=.zshrc", "bytes");
    expect(dotfile.name).toMatch(/^\.zshrc-[0-9A-Za-z]{6}$/);
  });

  it("stores the name verbatim with exact=1", async () => {
    const { name, url } = await uploaded(
      "?name=resume.pdf&exact=1",
      "pdf bytes",
    );

    expect(name).toBe("resume.pdf");
    expect(url).toBe("https://f.eriz.cc/resume.pdf");
    expect(await env.FILES.get("resume.pdf")).not.toBeNull();
  });

  // '.' and '..' are resolved away as path segments, so a file stored under one
  // could never be served back, deleted or renamed
  it("400s an exact name of nothing but dots", async () => {
    for (const name of [".", "..", "..."]) {
      const response = await upload(
        `?name=${encodeURIComponent(name)}&exact=1`,
        "bytes",
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: `'${name}' is reserved` });
      expect(await env.FILES.head(name)).toBeNull();
    }
  });

  it("409s rather than replacing an existing exact-name file", async () => {
    await env.FILES.put("resume.pdf", "original");

    const response = await upload("?name=resume.pdf&exact=1", "replacement");

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "'resume.pdf' already exists",
    });
    expect(await (await env.FILES.get("resume.pdf"))!.text()).toBe("original");
  });

  it("treats a bare ?exact as the opt-out", async () => {
    const { name, url } = await uploaded("?name=cv.pdf&exact", "pdf bytes");

    expect(name).toBe("cv.pdf");
    expect(url).toBe("https://f.eriz.cc/cv.pdf");
    expect(await env.FILES.get("cv.pdf")).not.toBeNull();
  });

  // presence is the signal, so any value opts out, including ones that read as
  // falsey. the tradeoff is deliberate: ?exact=false yields a clean url
  it("treats ?exact with any value as the opt-out", async () => {
    for (const form of ["exact=0", "exact=false", "exact=yes"]) {
      const original = `doc-${form.replace(/[^a-z0-9]/g, "")}.txt`;
      const { name } = await uploaded(`?name=${original}&${form}`, "bytes");
      expect(name).toBe(original);
    }
  });

  it("gives two uploads of the same filename different names, and both survive", async () => {
    const first = await uploaded("?name=notes.txt", "one");
    const second = await uploaded("?name=notes.txt", "two");

    expect(first.name).not.toBe(second.name);
    expect(await (await env.FILES.get(first.name))!.text()).toBe("one");
    expect(await (await env.FILES.get(second.name))!.text()).toBe("two");
  });

  it("serves the returned url and 404s the original name", async () => {
    const { name, url } = await uploaded("?name=secret.txt", "hidden");

    const served = await get(url);
    expect(served.status).toBe(200);
    expect(await served.text()).toBe("hidden");
    expect(name).not.toBe("secret.txt");
    expect((await get("https://f.eriz.cc/secret.txt")).status).toBe(404);
  });

  // there is no file index: r2 is the only record of an upload
  it("writes only the r2 object and touches no kv key", async () => {
    await env.LINKS.put("keepme", "https://example.com/keep");
    const before = (await env.LINKS.list()).keys.map((k) => k.name).sort();

    const { name } = await uploaded("?name=indexed.txt", "bytes");
    expect(await env.FILES.get(name)).not.toBeNull();

    const after = (await env.LINKS.list()).keys.map((k) => k.name).sort();
    expect(after).toEqual(before);
  });

  it("400s a missing name", async () => {
    const response = await upload("", "bytes");
    expect(response.status).toBe(400);
  });

  it("400s a name containing a slash, with or without exact", async () => {
    for (const query of ["?name=a/b.txt", "?name=a/b.txt&exact"]) {
      const response = await upload(query, "bytes");
      expect(response.status).toBe(400);
      expect((await response.json<{ error: string }>()).error).toBe(
        "file name may not contain '/'",
      );
    }
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });
});

// the router answers robots.txt on every host before the file host
describe("robots.txt as a file name", () => {
  const RESERVED = "'robots.txt' is reserved";

  it("400s it as an exact upload, multipart start or rename target", async () => {
    const upload1 = await upload("?name=robots.txt&exact", "x");
    expect(upload1.status).toBe(400);
    expect((await upload1.json<{ error: string }>()).error).toBe(RESERVED);
    const start = await get(
      "https://eriz.cc/api/uploads?name=robots.txt&exact",
      auth({ method: "POST" }),
    );
    expect(start.status).toBe(400);
    await env.FILES.put("from.txt", "x");
    const rename = await patchJson("files/from.txt", {
      name: "robots.txt",
      exact: true,
    });
    expect(rename.status).toBe(400);
    expect((await rename.json<{ error: string }>()).error).toBe(RESERVED);
    expect(await env.FILES.head("robots.txt")).toBeNull();
  });

  it("allows it with a token", async () => {
    const { name } = await uploaded("?name=robots.txt", "x");
    expect(name).toMatch(/^robots-[0-9A-Za-z]{6}\.txt$/);
    await env.FILES.put("from.txt", "x");
    const rename = await patchJson("files/from.txt", { name: "robots.txt" });
    expect(rename.status).toBe(200);
  });

  it("still reads, replaces and deletes a file stored under it", async () => {
    await env.FILES.put("robots.txt", "x");
    const read = await get("https://eriz.cc/api/files/robots.txt", auth());
    expect(read.status).toBe(200);
    expect((await putFile("robots.txt", "y")).status).toBe(200);
    const deleted = await get(
      "https://eriz.cc/api/files/robots.txt",
      auth({ method: "DELETE" }),
    );
    expect(deleted.status).toBe(204);
  });
});

describe("control characters and malformed unicode in a new file name", () => {
  const CONTROL = "file name may not contain a control character";

  it("400s an upload or a multipart start, with or without exact", async () => {
    for (const exact of ["", "&exact"]) {
      for (const name of ["a%0Ab.txt", "a%00", "%7F.txt"]) {
        const response = await upload(`?name=${name}${exact}`, "x");
        expect(response.status).toBe(400);
        expect((await response.json<{ error: string }>()).error).toBe(CONTROL);
        const start = await get(
          `https://eriz.cc/api/uploads?name=${name}${exact}`,
          auth({ method: "POST" }),
        );
        expect(start.status).toBe(400);
      }
    }
    expect((await env.FILES.list()).objects).toHaveLength(0);
  });

  it("400s a rename onto one, leaving the file where it was", async () => {
    await env.FILES.put("stay.txt", "x");
    for (const [name, error] of [
      ["a\nb.txt", CONTROL],
      ["a\ud800.txt", "file name must be well-formed unicode"],
    ]) {
      for (const exact of [true, false]) {
        const response = await patchJson("files/stay.txt", { name, exact });
        expect(response.status).toBe(400);
        expect((await response.json<{ error: string }>()).error).toBe(error);
      }
    }
    expect((await env.FILES.list()).objects.map((o) => o.key)).toEqual([
      "stay.txt",
    ]);
  });

  it("still reads, replaces, renames and deletes a file stored under one", async () => {
    await env.FILES.put("a\nb.txt", "x");
    const path = "files/a%0Ab.txt";
    expect((await get(`https://eriz.cc/api/${path}`, auth())).status).toBe(200);
    expect((await putFile("a\nb.txt", "y")).status).toBe(200);
    const renamed = await patchJson(path, { name: "fixed.txt", exact: true });
    expect(renamed.status).toBe(200);
    await env.FILES.put("c\nd.txt", "x");
    const deleted = await get(
      "https://eriz.cc/api/files/c%0Ad.txt",
      auth({ method: "DELETE" }),
    );
    expect(deleted.status).toBe(204);
  });
});

describe("PATCH /api/files/<name>", () => {
  function patchFile(
    name: string,
    body: Record<string, unknown>,
    jwt: string | null = token,
  ): Promise<Response> {
    return patchJson(
      `files/${encodeURIComponent(name)}`,
      { exact: true, ...body },
      jwt,
    );
  }

  it("renames a file and stops serving the old name", async () => {
    await env.FILES.put("old.txt", "payload");

    const response = await patchFile("old.txt", { name: "new.txt" });
    expect(response.status).toBe(200);
    expect(await response.json<{ name: string; url: string }>()).toEqual({
      name: "new.txt",
      url: "https://f.eriz.cc/new.txt",
      expires: null,
    });

    expect(await env.FILES.head("old.txt")).toBeNull();
    expect(await get("https://f.eriz.cc/old.txt")).toMatchObject({
      status: 404,
    });
  });

  // the body is piped from get() into put(), so this is what proves the stream
  // survives the round trip intact
  it("preserves the bytes exactly", async () => {
    const payload = "line one\nline two\néèê binary-ish \x01\x02";
    await env.FILES.put("bytes.txt", payload);

    await patchFile("bytes.txt", { name: "moved.txt" });

    const served = await get("https://f.eriz.cc/moved.txt");
    expect(served.status).toBe(200);
    expect(await served.text()).toBe(payload);
  });

  it("sets the content type from the new extension", async () => {
    await env.FILES.put("thing.txt", "not really html", {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    });

    await patchFile("thing.txt", { name: "thing.json" });

    const served = await get("https://f.eriz.cc/thing.json");
    expect(served.headers.get("content-type")).toMatch(/application\/json/);
  });

  // a rename is a copy, so r2 would stamp the new object with the time of the
  // rename and the listing would report the file as newly created
  it("keeps the original upload time across a rename", async () => {
    await env.FILES.put("dated.txt", "bytes");
    const before = (await listAllFiles(env.FILES)).find(
      (f) => f.name === "dated.txt",
    )?.created;

    await patchFile("dated.txt", { name: "renamed.txt" });

    const after = (await listAllFiles(env.FILES)).find(
      (f) => f.name === "renamed.txt",
    )?.created;
    expect(after).toBe(before);
  });

  // a second rename reads the pinned time back rather than the copy's own
  it("keeps the original upload time across two renames", async () => {
    await env.FILES.put("twice.txt", "bytes");
    const before = (await listAllFiles(env.FILES)).find(
      (f) => f.name === "twice.txt",
    )?.created;

    await patchFile("twice.txt", { name: "once.txt" });
    await patchFile("once.txt", { name: "again.txt" });

    const after = (await listAllFiles(env.FILES)).find(
      (f) => f.name === "again.txt",
    )?.created;
    expect(after).toBe(before);
  });

  it("400s a rename to a name of nothing but dots", async () => {
    await env.FILES.put("keep.txt", "payload");

    const response = await patchFile("keep.txt", { name: ".." });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "'..' is reserved" });
    expect(await (await env.FILES.get("keep.txt"))?.text()).toBe("payload");
  });

  it("409s a name that already exists and touches neither object", async () => {
    await env.FILES.put("from.txt", "from-bytes");
    await env.FILES.put("to.txt", "to-bytes");

    const response = await patchFile("from.txt", { name: "to.txt" });
    expect(response.status).toBe(409);
    expect(await (await env.FILES.get("from.txt"))?.text()).toBe("from-bytes");
    expect(await (await env.FILES.get("to.txt"))?.text()).toBe("to-bytes");
  });

  it("renaming to the same name is allowed and changes nothing", async () => {
    await env.FILES.put("still.txt", "same-bytes");

    const response = await patchFile("still.txt", { name: "still.txt" });
    expect(response.status).toBe(200);
    expect(await (await env.FILES.get("still.txt"))?.text()).toBe("same-bytes");
  });

  it("404s a file that does not exist and creates nothing", async () => {
    const response = await patchFile("ghost.txt", { name: "real.txt" });
    expect(response.status).toBe(404);
    expect(await env.FILES.head("real.txt")).toBeNull();
  });

  it("400s a new name containing '//'", async () => {
    await env.FILES.put("flat.txt", "bytes");

    const response = await patchFile("flat.txt", { name: "a//b.txt" });
    expect(response.status).toBe(400);
    expect(await env.FILES.head("flat.txt")).not.toBeNull();
  });

  it("400s an empty or non-string name", async () => {
    await env.FILES.put("guard.txt", "bytes");

    for (const name of ["", 42, null, undefined]) {
      const response = await patchFile("guard.txt", { name });
      expect(response.status).toBe(400);
    }
    expect(await env.FILES.head("guard.txt")).not.toBeNull();
  });

  // patchFile sends exact, so dropping the token is possible but deliberate
  it("drops a file's token under an exact rename", async () => {
    const created = await uploaded("?name=notes.txt", "bytes");
    expect(created.name).toMatch(/^notes-[0-9a-zA-Z]{6}\.txt$/);

    await patchFile(created.name, { name: "plain.txt" });
    expect(await env.FILES.head("plain.txt")).not.toBeNull();
    expect(await env.FILES.head(created.name)).toBeNull();
  });

  it("403s a cross-origin PATCH and leaves the object alone", async () => {
    await env.FILES.put("csrfpatch.txt", "orig");

    const response = await patchJson(
      "files/csrfpatch.txt",
      { name: "pwned.txt" },
      token,
      { origin: "https://evil.example" },
    );
    expect(response.status).toBe(403);
    expect(await env.FILES.head("csrfpatch.txt")).not.toBeNull();
    expect(await env.FILES.head("pwned.txt")).toBeNull();
  });
});

describe("DELETE /api/files/<name>", () => {
  // r2 delete is idempotent, so without an existence check a typo looks like success
  it("404s a file that does not exist", async () => {
    const response = await get(
      "https://eriz.cc/api/files/never-existed.txt",
      auth({ method: "DELETE" }),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: "no such file: never-existed.txt",
    });
  });

  it("removes the r2 object", async () => {
    const { name } = await uploaded("?name=temp.txt", "bytes");
    expect(await env.FILES.get(name)).not.toBeNull();

    const response = await get(
      `https://eriz.cc/api/files/${encodeURIComponent(name)}`,
      auth({ method: "DELETE" }),
    );
    expect(response.status).toBe(204);
    expect(await env.FILES.get(name)).toBeNull();

    const visit = await get(`https://f.eriz.cc/${encodeURIComponent(name)}`);
    expect(visit.status).toBe(404);
  });

  it("decodes a percent-escaped name", async () => {
    await env.FILES.put("my file.txt", "bytes");

    const response = await get(
      "https://eriz.cc/api/files/my%20file.txt",
      auth({ method: "DELETE" }),
    );
    expect(response.status).toBe(204);
    expect(await env.FILES.get("my file.txt")).toBeNull();
  });
});

describe("GET /admin", () => {
  it("serves a self-contained page", async () => {
    const response = await get("https://eriz.cc/admin", auth());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/text\/html/);

    const html = await response.text();
    // the css and js files are inlined, not left as unsubstituted placeholders
    expect(html).toContain("prefers-color-scheme");
    expect(html).not.toMatch(/__(STYLE|SCRIPT|NONCE)__/);
    // no external subresources of any kind
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+stylesheet/i);
    expect(html).not.toMatch(/https?:\/\/(?!example\.com)[a-z]/i);
  });

  it("offers the exact-name opt-out unchecked, so uploads default to a token", async () => {
    const html = await (await get("https://eriz.cc/admin", auth())).text();
    const input = /<input[^>]*id="file-exact"[^>]*>/.exec(html)?.[0];

    expect(input).toBeTruthy();
    expect(input).toContain('type="checkbox"');
    // a default-checked box would silently restore guessable urls
    expect(input).not.toMatch(/\bchecked\b/);
  });

  // the page is a constant: an identity that reaches it at all is a bug, since
  // there would then be escaping to get wrong
  it("does not interpolate the identity into the html", async () => {
    const evil = await signJwt(
      key,
      claims({ email: '<img src=x onerror=alert(1)>"&' }),
    );
    const hostile = await (
      await get("https://eriz.cc/admin", auth({}, evil))
    ).text();
    const ordinary = await (await get("https://eriz.cc/admin", auth())).text();

    expect(hostile).not.toContain("<img src=x");
    expect(hostile).not.toContain("onerror");
    expect(ordinary).not.toContain(EMAIL);
    // identical but for the nonce, so no caller can shape the document
    expect(hostile.replace(/nonce="[^"]*"/g, "")).toBe(
      ordinary.replace(/nonce="[^"]*"/g, ""),
    );
  });

  it("sends a nonce csp matching the inline script and style tags", async () => {
    const response = await get("https://eriz.cc/admin", auth());
    const csp = response.headers.get("content-security-policy") ?? "";
    const html = await response.text();

    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
    expect(csp).toContain(`style-src 'nonce-${nonce}'`);
    // the tags the browser must be allowed to run carry that exact nonce
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).not.toContain("__NONCE__");
    // a nonce plus 'unsafe-inline' would make the nonce pointless
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("default-src 'none'");
  });

  it("gives every response a different nonce", async () => {
    const nonceOf = async (r: Response) =>
      /'nonce-([^']+)'/.exec(
        r.headers.get("content-security-policy") ?? "",
      )?.[1];
    const first = await nonceOf(await get("https://eriz.cc/admin", auth()));
    const second = await nonceOf(await get("https://eriz.cc/admin", auth()));

    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
  });

  // an in-page overlay, not the browser built-in: prompt() can only ask for one
  // value at a time. not <dialog> either, whose top layer kept painting the
  // modal after it was closed.
  it("edits through an in-page modal, not the browser built-in", async () => {
    const html = await (await get("https://eriz.cc/admin", auth())).text();
    expect(html).toContain('"modal-box"');
    expect(html).not.toContain("prompt(");
    expect(html).not.toContain("showModal");
  });

  it("has no inline event handler attributes, which a nonce would not cover", async () => {
    const response = await get("https://eriz.cc/admin", auth());
    const html = await response.text();
    expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);
  });
});

// the real assets are checked at module scope, so loading the worker, which
// imports src/admin/admin.ts, is the live assertion; these cover the guard itself
describe("inline asset guard", () => {
  it("rejects content that would close its own block", () => {
    expect(() =>
      assertInlinable("x.js", "var a = '</script>';", "</script"),
    ).toThrow(/escape/);
  });

  it("matches case insensitively, as the html parser does", () => {
    expect(() => assertInlinable("x.css", "a{}</STYLE>", "</style")).toThrow(
      /escape/,
    );
  });

  it("passes content with no closing tag", () => {
    expect(() =>
      assertInlinable("x.js", "const a = 1;", "</script"),
    ).not.toThrow();
  });
});

describe("csrf origin check on /api", () => {
  const EVIL = "https://evil.com";

  it("403s a cross-origin POST and writes nothing", async () => {
    const response = await get(
      "https://eriz.cc/api/links",
      auth({
        method: "POST",
        headers: { origin: EVIL, "content-type": "application/json" },
        body: JSON.stringify({
          url: "https://example.com/csrf",
          slug: "csrflink",
        }),
      }),
    );

    expect(response.status).toBe(403);
    expect(await env.LINKS.get("csrflink")).toBeNull();
  });

  it("403s a cross-origin DELETE and leaves the link in place", async () => {
    await env.LINKS.put("csrfkeep", "https://example.com/keep");

    const response = await get(
      "https://eriz.cc/api/links/csrfkeep",
      auth({ method: "DELETE", headers: { origin: EVIL } }),
    );

    expect(response.status).toBe(403);
    expect(await env.LINKS.get("csrfkeep")).toBe("https://example.com/keep");
  });

  it("403s a cross-origin upload and stores no object", async () => {
    const response = await upload("?name=csrf.txt", "bytes", { origin: EVIL });

    expect(response.status).toBe(403);
    expect(await env.FILES.get("csrf.txt")).toBeNull();
  });

  it("403s a cross-origin DELETE of a file and leaves the object", async () => {
    await env.FILES.put("csrfkeep.txt", "bytes");

    const response = await get(
      "https://eriz.cc/api/files/csrfkeep.txt",
      auth({ method: "DELETE", headers: { origin: EVIL } }),
    );

    expect(response.status).toBe(403);
    expect(await env.FILES.get("csrfkeep.txt")).not.toBeNull();
  });

  it("rejects an origin that merely looks like the allowed one", async () => {
    // f.eriz.cc is same-site and serves uploaded pages, and a sandboxed page sends null
    for (const origin of [
      "http://eriz.cc",
      "https://eriz.cc.evil.com",
      "https://www.eriz.cc",
      "https://f.eriz.cc",
      "null",
    ]) {
      const response = await get(
        "https://eriz.cc/api/links",
        auth({
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({
            url: "https://example.com",
            slug: `near-${origin}`,
          }),
        }),
      );
      expect(response.status).toBe(403);
    }
  });

  it("allows a same-origin POST and writes", async () => {
    const response = await get(
      "https://eriz.cc/api/links",
      auth({
        method: "POST",
        headers: {
          origin: "https://eriz.cc",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          url: "https://example.com/same",
          slug: "sameorigin",
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(await env.LINKS.get("sameorigin")).toBe("https://example.com/same");
  });

  it("allows a same-origin DELETE", async () => {
    await env.LINKS.put("sameorigindel", "https://example.com/x");

    const response = await get(
      "https://eriz.cc/api/links/sameorigindel",
      auth({ method: "DELETE", headers: { origin: "https://eriz.cc" } }),
    );

    expect(response.status).toBe(204);
    expect(await env.LINKS.get("sameorigindel")).toBeNull();
  });

  // a missing origin means a non-browser client, which cannot be a csrf vector
  it("allows a POST with no origin header at all", async () => {
    const response = await postLink({
      url: "https://example.com/noorigin",
      slug: "noorigin",
    });

    expect(response.status).toBe(201);
    expect(await env.LINKS.get("noorigin")).toBe(
      "https://example.com/noorigin",
    );
  });

  it("does not block a cross-origin GET", async () => {
    const response = await get(
      "https://eriz.cc/api/list",
      auth({ headers: { origin: EVIL } }),
    );
    expect(response.status).toBe(200);
  });
});

describe("upload size cap", () => {
  const CAP = 100 * 1000 * 1000;

  it("413s an upload declaring more than the cap and stores nothing", async () => {
    const response = await get(
      "https://eriz.cc/api/files?name=huge.bin",
      auth({
        method: "POST",
        headers: { "content-length": String(CAP + 1) },
        body: "small",
      }),
    );

    expect(response.status).toBe(413);
    expect(await env.FILES.get("huge.bin")).toBeNull();
  });

  // ties this file's CAP to the api's constant: bumping one without the other
  // fails here rather than silently leaving the admin page on the old limit
  it("reports the cap in /api/list", async () => {
    const body = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<{
      maxUploadBytes: number;
    }>();
    expect(body.maxUploadBytes).toBe(CAP);
  });

  it("411s an upload with no content-length and stores nothing", async () => {
    const response = await get(
      "https://eriz.cc/api/files?name=nolength.bin",
      auth({ method: "POST", body: "bytes" }),
    );

    expect(response.status).toBe(411);
    expect(await env.FILES.get("nolength.bin")).toBeNull();
  });

  // a negative or fractional length would throw inside FixedLengthStream, so it
  // is a 400 up front rather than an uncaught 500
  it("400s a negative content-length and stores nothing", async () => {
    const response = await get(
      "https://eriz.cc/api/files?name=neg.bin&exact=1",
      auth({
        method: "POST",
        headers: { "content-length": "-5" },
        body: "bytes",
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "content-length must be a non-negative integer",
    });
    expect(await env.FILES.get("neg.bin")).toBeNull();
  });

  it("400s a fractional content-length and stores nothing", async () => {
    const response = await get(
      "https://eriz.cc/api/files?name=frac.bin&exact=1",
      auth({
        method: "POST",
        headers: { "content-length": "10.5" },
        body: "bytes",
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "content-length must be a non-negative integer",
    });
    expect(await env.FILES.get("frac.bin")).toBeNull();
  });

  it("400s a body over the cap that declared a smaller content-length", async () => {
    const response = await get(
      "https://eriz.cc/api/files?name=liar.bin&exact=1",
      auth({
        method: "POST",
        headers: { "content-length": "5" },
        body: new Uint8Array(CAP + 1),
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "the body does not match its content-length of 5 bytes",
    });
    expect(await env.FILES.get("liar.bin")).toBeNull();
  });

  // the bodies here are the full declared size: the transfer is pinned to
  // content-length, so a stand-in body would fail as a truncated upload rather
  // than prove anything about the boundary
  it("accepts an upload just under the cap", async () => {
    const response = await get(
      "https://eriz.cc/api/files?name=justunder.bin&exact=1",
      auth({
        method: "POST",
        headers: { "content-length": String(CAP - 1) },
        body: new Uint8Array(CAP - 1),
      }),
    );

    expect(response.status).toBe(201);
    expect(await env.FILES.get("justunder.bin")).not.toBeNull();
  });

  it("accepts an upload exactly at the cap", async () => {
    const response = await get(
      "https://eriz.cc/api/files?name=exact.bin",
      auth({
        method: "POST",
        headers: { "content-length": String(CAP) },
        body: new Uint8Array(CAP),
      }),
    );

    expect(response.status).toBe(201);
  });

  it("400s a truncated body that never reaches its content-length", async () => {
    const response = await get(
      "https://eriz.cc/api/files?name=short.bin&exact=1",
      auth({
        method: "POST",
        headers: { "content-length": "1024" },
        body: "only a few bytes",
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "the body does not match its content-length of 1024 bytes",
    });
    expect(await env.FILES.get("short.bin")).toBeNull();
  });
});

describe("upload failures", () => {
  it("502s and logs both reasons when only storage failed", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const request = new Request("https://eriz.cc/api/files", {
        method: "POST",
        body: "abc",
      });
      const result = await streamInto(request, 3, async (body) => {
        await body.cancel();
        throw new Error("r2 is down");
      });
      expect(result).toBeInstanceOf(Response);
      const response = result as Response;
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "the file could not be stored, try again",
      });
      expect(String(errors.mock.calls[0]?.[0])).toContain("r2 is down");
    } finally {
      errors.mockRestore();
    }
  });

  // r2 caps a key at 1024 bytes, and the token adds 7 more
  it("400s a name the token would push over the key limit", async () => {
    const name = `${"a".repeat(1016)}.txt`;
    const tokenized = await upload(`?name=${name}`, "x");
    expect(tokenized.status).toBe(400);
    expect(await tokenized.json()).toEqual({
      error: "file name exceeds 1024 bytes with its token",
    });
    expect((await upload(`?name=${name}&exact`, "x")).status).toBe(201);

    const multipart = await get(
      `https://eriz.cc/api/uploads?name=${name}`,
      auth({ method: "POST" }),
    );
    expect(multipart.status).toBe(400);

    const renamed = await patchJson(`files/${name}`, { name });
    expect(renamed.status).toBe(400);
    expect(await env.FILES.head(name)).not.toBeNull();
  });
});

describe("write log", () => {
  it("logs one json line per successful write, naming who and what", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const ray = { "cf-ray": "ray1" };
      await postLink({ url: "https://example.com", slug: "logged" });
      await patchJson("links/logged", { slug: "logged2" });
      await upload("?name=log.txt&exact", "x", ray);
      // a write that fails logs nothing
      await upload("?name=log.txt&exact", "x");
      await putFile("log.txt", "y");
      await patchJson("files/log.txt", { name: "log2.txt", exact: true });
      for (const path of ["links/logged2", "files/log2.txt"]) {
        await get(`https://eriz.cc/api/${path}`, auth({ method: "DELETE" }));
      }
      const lines = logs.mock.calls.map(
        ([line]) => JSON.parse(String(line)) as Record<string, string>,
      );
      expect(lines).toEqual([
        {
          event: "write",
          identity: EMAIL,
          action: "link.create",
          key: "logged",
          ray: null,
        },
        {
          event: "write",
          identity: EMAIL,
          action: "link.edit",
          key: "logged2",
          from: "logged",
          ray: null,
        },
        {
          event: "write",
          identity: EMAIL,
          action: "file.upload",
          key: "log.txt",
          ray: "ray1",
        },
        {
          event: "write",
          identity: EMAIL,
          action: "file.replace",
          key: "log.txt",
          ray: null,
        },
        {
          event: "write",
          identity: EMAIL,
          action: "file.rename",
          key: "log2.txt",
          from: "log.txt",
          ray: null,
        },
        {
          event: "write",
          identity: EMAIL,
          action: "link.delete",
          key: "logged2",
          ray: null,
        },
        {
          event: "write",
          identity: EMAIL,
          action: "file.delete",
          key: "log2.txt",
          ray: null,
        },
      ]);
    } finally {
      logs.mockRestore();
    }
  });
});

describe("method guard", () => {
  it("lets POST past the router guard and into the api handler", async () => {
    // /api/list rejects POST itself; its route-specific Allow value proves the
    // 405 came from the api handler rather than the outer read-only guard.
    const post = await get(
      "https://eriz.cc/api/list",
      auth({ method: "POST" }),
    );
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });

  it("still 405s POST to a non-api path", async () => {
    for (const path of ["/admin", "/f/x.txt", "/anything", "/robots.txt"]) {
      const response = await get(
        `https://eriz.cc${path}`,
        auth({ method: "POST" }),
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
    }
  });

  it("still 405s DELETE to a non-api path", async () => {
    const response = await get(
      "https://eriz.cc/somelink",
      auth({ method: "DELETE" }),
    );
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });

  it("405s unsupported api methods with each route's Allow header", async () => {
    const cases: [string, string, string][] = [
      ["/api/list", "POST", "GET, HEAD"],
      ["/api/links", "PUT", "POST"],
      ["/api/links/example", "POST", "PATCH, DELETE"],
      ["/api/files", "DELETE", "POST"],
      ["/api/files/example.txt", "POST", "GET, HEAD, PUT, PATCH, DELETE"],
      ["/api/uploads", "GET", "POST"],
      ["/api/uploads/someid", "POST", "DELETE"],
      ["/api/uploads/someid/complete", "GET", "POST"],
      ["/api/uploads/someid/1", "GET", "PUT"],
    ];

    for (const [path, method, allow] of cases) {
      const response = await get(`https://eriz.cc${path}`, auth({ method }));
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe(allow);
    }
  });
});

describe("api route resolution", () => {
  it("404s an unknown /api path rather than redirecting", async () => {
    const response = await get("https://eriz.cc/api/nope", auth());
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not found" });
  });

  it("404s an authenticated bare /api", async () => {
    const response = await get("https://eriz.cc/api", auth());
    expect(response.status).toBe(404);
  });

  it("tolerates a trailing slash on a collection", async () => {
    const response = await get("https://eriz.cc/api/list/", auth());
    expect(response.status).toBe(200);
  });

  it("tolerates a trailing slash on a write", async () => {
    const response = await get(
      "https://eriz.cc/api/links/",
      auth({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com", slug: "trail" }),
      }),
    );
    expect(response.status).toBe(201);
  });
});

// mirrors the "a slug named f cannot hijack /f/" test in files.test.ts
describe("reserved route hijacking", () => {
  it("does not let a kv key named api hijack /api", async () => {
    await env.LINKS.put("api", "https://example.com/leak");

    const response = await get("https://eriz.cc/api");
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
  });

  it("does not let a kv key named admin hijack /admin", async () => {
    await env.LINKS.put("admin", "https://example.com/leak");

    const anonymous = await get("https://eriz.cc/admin");
    expect(anonymous.status).toBe(403);
    expect(anonymous.headers.get("location")).toBeNull();

    const authed = await get("https://eriz.cc/admin", auth());
    expect(authed.status).toBe(200);
    expect(authed.headers.get("location")).toBeNull();
  });

  it("does not let a kv key named api hijack a nested api route", async () => {
    await env.LINKS.put("api", "https://example.com/leak");

    const response = await get("https://eriz.cc/api/list");
    expect(response.status).toBe(403);
  });

  // every top-level name the router claims in index.ts must be un-creatable as a
  // slug, else a link shadows the route. add + reserve a name here per new route.
  it("reserves every top-level route name against slug creation", async () => {
    for (const slug of ["api", "admin", "f", "p", "robots.txt"]) {
      const response = await postLink({ url: "https://example.com", slug });
      expect(response.status).toBe(400);
      expect(await env.LINKS.get(slug)).toBeNull();
    }
  });
});

// the file host is matched first, so a reorder that let these through would put
// the api on a host access may not cover
describe("the file host never reaches the api or the admin page", () => {
  it("404s f.eriz.cc/api paths as file names, even with a token", async () => {
    const list = await get("https://f.eriz.cc/api/list", auth());
    expect(list.status).toBe(404);
    expect(list.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    const create = await get(
      "https://f.eriz.cc/api/links",
      auth({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com", slug: "viaf" }),
      }),
    );
    expect(create.status).toBe(404);
    expect(await env.LINKS.get("viaf")).toBeNull();
  });

  it("serves f.eriz.cc/admin as a file name, not the admin page", async () => {
    const missing = await get("https://f.eriz.cc/admin", auth());
    expect(missing.status).toBe(404);
    await env.FILES.put("admin", "just a file");
    const file = await get("https://f.eriz.cc/admin", auth());
    expect(await file.text()).toBe("just a file");
  });
});

// the cli signs in with an access service token, which carries common_name, not email
describe("service token", () => {
  it("reaches the api, identified by its common_name", async () => {
    const service = claims({ common_name: "cli.access" });
    delete service.email;
    const jwt = await signJwt(key, service);
    const response = await get("https://eriz.cc/api/list", auth({}, jwt));
    expect(response.status).toBe(200);
    expect((await response.json<ListResponse>()).email).toBe("cli.access");
  });
});

describe("public routes stay open with no token", () => {
  it("still 302s a known slug", async () => {
    await env.LINKS.put("public1", "https://example.com/public");

    const response = await get("https://eriz.cc/public1");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/public");
  });

  it("still serves a file", async () => {
    await env.FILES.put("public.txt", "open");

    const response = await get("https://f.eriz.cc/public.txt");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("open");
  });

  it("still serves robots.txt and the portfolio fallback", async () => {
    expect((await get("https://eriz.cc/robots.txt")).status).toBe(200);

    const fallback = await get("https://eriz.cc/");
    expect(fallback.status).toBe(302);
    expect(fallback.headers.get("location")).toBe("https://ericzshen.com/");
  });
});

// mirrors each request cli/commands.ts sends and the fields it reads back, so a
// server-side rename fails here instead of silently in the cli
describe("cli contract", () => {
  it("serves every request the cli makes, with the fields it reads", async () => {
    const link = await postLink({
      url: "https://example.com/c",
      slug: "cli",
      ttl: 3600,
    });
    expect(await link.json()).toEqual({
      slug: "cli",
      url: "https://example.com/c",
      short: "https://eriz.cc/cli",
      expires: ANY_ISO,
    });

    const file = await upload("?name=cli.txt&exact", "x");
    expect(await file.json()).toEqual({
      name: "cli.txt",
      url: "https://f.eriz.cc/cli.txt",
      expires: null,
    });

    const list = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<ListResponse>();
    expect(Object.keys(list.links[0]!).sort()).toEqual([
      "created",
      "expires",
      "short",
      "slug",
      "url",
    ]);
    expect(Object.keys(list.files[0]!).sort()).toEqual([
      "created",
      "expires",
      "name",
      "size",
      "url",
    ]);
    expect(list.maxUploadBytes).toBe(MAX_UPLOAD_BYTES);
    expect(list.partBytes).toBe(PART_BYTES);

    // eriz file get, file put, link put, mv and rm
    const read = await get("https://eriz.cc/api/files/cli.txt", auth());
    expect(await read.text()).toBe("x");
    expect((await putFile("cli.txt", "y")).status).toBe(200);
    expect(
      (await patchJson("links/cli", { url: "https://example.com/d" })).status,
    ).toBe(200);
    expect((await patchJson("links/cli", { slug: "cli2" })).status).toBe(200);
    expect(
      (await patchJson("files/cli.txt", { name: "cli2.txt", exact: true }))
        .status,
    ).toBe(200);
    for (const path of ["links/cli2", "files/cli2.txt"]) {
      const response = await get(
        `https://eriz.cc/api/${path}`,
        auth({ method: "DELETE" }),
      );
      expect(response.status).toBe(204);
    }
  });
});

describe("link url limit", () => {
  // the url is mirrored into kv metadata, which kv caps at 1024 bytes
  it("400s a url over the cap on create", async () => {
    const url = `https://example.com/${"a".repeat(960)}`;
    const response = await postLink({ url });
    expect(response.status).toBe(400);
    expect((await response.json<{ error: string }>()).error).toBe(
      "url exceeds 940 bytes",
    );
  });

  // json-escaped, the url plus its quotes lands exactly on the cap
  it("accepts a url at the cap", async () => {
    const url = `https://example.com/${"a".repeat(938 - 20)}`;
    const response = await postLink({ url, slug: "atcapurl" });
    expect(response.status).toBe(201);
  });

  it("400s a url over the cap on edit, leaving the link alone", async () => {
    await postLink({ url: "https://example.com/x", slug: "longurl" });
    const response = await patchJson("links/longurl", {
      url: `https://example.com/${"a".repeat(960)}`,
    });
    expect(response.status).toBe(400);
    expect(await env.LINKS.get("longurl")).toBe("https://example.com/x");
  });

  it("renames a link whose stored url predates the size cap", async () => {
    const url = `https://example.com/${"a".repeat(950)}`;
    await env.LINKS.put("oldlong", url, { metadata: { url } });
    const response = await patchJson("links/oldlong", { slug: "newlong" });
    expect(response.status).toBe(200);
    expect(await env.LINKS.get("newlong")).toBe(url);
  });
});

describe("link expiry and short urls", () => {
  it("returns the short url and stamps an expiry for a ttl", async () => {
    const before = Date.now();
    const response = await postLink({
      url: "https://example.com/t",
      slug: "temp",
      ttl: 3600,
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      slug: "temp",
      url: "https://example.com/t",
      short: "https://eriz.cc/temp",
      expires: ANY_ISO,
    });
    const { metadata } = await env.LINKS.getWithMetadata<{ expires: string }>(
      "temp",
    );
    const expires = Date.parse(metadata!.expires);
    expect(expires).toBeGreaterThanOrEqual(before + 3600_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 3600_000);
  });

  it("400s a ttl under a minute or not a whole number", async () => {
    for (const ttl of [59, 1.5, "3600", -1]) {
      const response = await postLink({ url: "https://example.com", ttl });
      expect(response.status).toBe(400);
      expect((await response.json<{ error: string }>()).error).toBe(
        "ttl must be a whole number of seconds, at least 60",
      );
    }
  });

  // too large for a date, which used to throw a 500
  it("400s a ttl over ten years on a link or a file", async () => {
    expect(
      (await postLink({ url: "https://example.com", ttl: 1e300 })).status,
    ).toBe(400);
    expect((await upload("?name=t.txt&ttl=1e300", "x")).status).toBe(400);
  });

  // isExpired never expires an unparseable stamp, so an edit keeps it unexpiring
  it("edits a link whose stored expiry cannot be parsed", async () => {
    await env.LINKS.put("oddstamp", "https://example.com/o", {
      metadata: { url: "https://example.com/o", expires: "soon" },
    });
    const response = await patchJson("links/oddstamp", {
      url: "https://example.com/p",
    });
    expect(response.status).toBe(200);
    expect(await env.LINKS.get("oddstamp")).toBe("https://example.com/p");
  });

  it("keeps the expiry across a rename", async () => {
    await postLink({ url: "https://example.com/r", slug: "short1", ttl: 3600 });
    const before = await env.LINKS.getWithMetadata<{ expires: string }>(
      "short1",
    );
    expect((await patchJson("links/short1", { slug: "short2" })).status).toBe(
      200,
    );
    const after = await env.LINKS.getWithMetadata<{ expires: string }>(
      "short2",
    );
    expect(after.metadata!.expires).toBe(before.metadata!.expires);
  });

  it("returns the kept expiry from an edit", async () => {
    await postLink({ url: "https://example.com/k", slug: "kept", ttl: 3600 });
    const { metadata } = await env.LINKS.getWithMetadata<{ expires: string }>(
      "kept",
    );
    const response = await patchJson("links/kept", {
      url: "https://example.com/k2",
    });
    expect(await response.json()).toMatchObject({
      expires: metadata!.expires,
    });
  });

  it("sets a new expiry from a ttl on edit", async () => {
    await postLink({ url: "https://example.com/n", slug: "renew" });
    const before = Date.now();
    const response = await patchJson("links/renew", { ttl: 7200 });
    expect(response.status).toBe(200);
    const { expires } = await response.json<{ expires: string }>();
    expect(Date.parse(expires)).toBeGreaterThanOrEqual(before + 7200_000);
    const { metadata } = await env.LINKS.getWithMetadata<{ expires: string }>(
      "renew",
    );
    expect(metadata!.expires).toBe(expires);
  });

  it("clears the expiry with ttl null", async () => {
    await postLink({
      url: "https://example.com/c",
      slug: "forever",
      ttl: 3600,
    });
    const response = await patchJson("links/forever", { ttl: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expires: null });
    const { metadata } =
      await env.LINKS.getWithMetadata<Record<string, string>>("forever");
    expect(metadata!.expires).toBeUndefined();
    expect(metadata!.url).toBe("https://example.com/c");
  });

  it("400s a bad ttl on edit, leaving the link alone", async () => {
    await postLink({ url: "https://example.com/b", slug: "badttl" });
    for (const ttl of [30, "3600"]) {
      const response = await patchJson("links/badttl", { ttl });
      expect(response.status).toBe(400);
    }
    const { metadata } =
      await env.LINKS.getWithMetadata<Record<string, string>>("badttl");
    expect(metadata!.expires).toBeUndefined();
  });

  // the edit pushes kv's own expiration to its one-minute floor, past the stamp
  it("stops redirecting at the stored expiry after an edit just before it", async () => {
    const start = Date.now();
    await postLink({ url: "https://example.com/a", slug: "late", ttl: 60 });
    try {
      vi.setSystemTime(start + 50_000);
      const edit = await patchJson("links/late", {
        url: "https://example.com/b",
      });
      expect(edit.status).toBe(200);
      vi.setSystemTime(start + 90_000);
      const response = await get("https://eriz.cc/late");
      expect(response.headers.get("location")).not.toBe(
        "https://example.com/b",
      );
      expect(response.headers.get("location")).toBe("https://ericzshen.com/");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the short url and expiry, and hides a link past its expiry", async () => {
    await postLink({
      url: "https://example.com/l",
      slug: "listed2",
      ttl: 3600,
    });
    await env.LINKS.put("gone", "https://example.com/g", {
      metadata: {
        url: "https://example.com/g",
        expires: "2020-01-01T00:00:00.000Z",
      },
    });
    const list = await (
      await get("https://eriz.cc/api/list", auth())
    ).json<ListResponse>();
    expect(list.links.map((link) => link.slug)).toEqual(["listed2"]);
    expect(list.links[0]).toMatchObject({
      short: "https://eriz.cc/listed2",
      expires: ANY_ISO,
    });
  });
});

describe("GET /api/files/<name>", () => {
  it("returns the bytes as a sandboxed attachment", async () => {
    await env.FILES.put("page.html", "<script>x</script>");
    const response = await get("https://eriz.cc/api/files/page.html", auth());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toBe("attachment");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(await response.text()).toBe("<script>x</script>");
  });

  it("404s a missing or expired file", async () => {
    const missing = await get("https://eriz.cc/api/files/none.txt", auth());
    expect(missing.status).toBe(404);
    await env.FILES.put("old.txt", "x", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    const old = await get("https://eriz.cc/api/files/old.txt", auth());
    expect(old.status).toBe(404);
  });

  it("sends the etag a replace can match", async () => {
    await env.FILES.put("tagged.txt", "x");
    const response = await get("https://eriz.cc/api/files/tagged.txt", auth());
    expect(response.headers.get("etag")).toBe(
      (await env.FILES.head("tagged.txt"))!.httpEtag,
    );
  });
});

// hono answers HEAD with the GET route but keeps the method, so it must never
// reach a write
describe("HEAD /api/files/<name>", () => {
  it("reads the metadata, leaving the file alone and logging nothing", async () => {
    await env.FILES.put("probe.txt", "kept bytes");
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const response = await get(
        "https://eriz.cc/api/files/probe.txt",
        auth({ method: "HEAD" }),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("");
      expect(response.headers.get("etag")).toBe(
        (await env.FILES.head("probe.txt"))!.httpEtag,
      );
      expect(response.headers.get("content-length")).toBe("10");
      expect(logs).not.toHaveBeenCalled();
    } finally {
      logs.mockRestore();
    }
    expect(await (await env.FILES.get("probe.txt"))!.text()).toBe("kept bytes");
  });

  it("404s a missing or expired file", async () => {
    await env.FILES.put("old.txt", "x", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    for (const name of ["none.txt", "old.txt"]) {
      const response = await get(
        `https://eriz.cc/api/files/${name}`,
        auth({ method: "HEAD" }),
      );
      expect(response.status).toBe(404);
    }
    expect(await env.FILES.head("old.txt")).not.toBeNull();
  });
});

describe("PUT /api/files/<name>", () => {
  it("replaces the bytes and keeps the name, created and expiry", async () => {
    await env.FILES.put("keep-Ab3xYz.txt", "old", {
      customMetadata: {
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    });

    const response = await putFile("keep-Ab3xYz.txt", "new bytes");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      name: "keep-Ab3xYz.txt",
      url: "https://f.eriz.cc/keep-Ab3xYz.txt",
      expires: "2099-01-01T00:00:00.000Z",
    });
    const object = await env.FILES.get("keep-Ab3xYz.txt");
    expect(await object!.text()).toBe("new bytes");
    expect(object!.customMetadata).toEqual({
      created: "2026-01-01T00:00:00.000Z",
      expires: "2099-01-01T00:00:00.000Z",
    });
    expect(object!.httpMetadata?.contentType).toBe("text/plain; charset=utf-8");
  });

  it("404s a file that does not exist, writing nothing", async () => {
    expect((await putFile("ghost.txt", "x")).status).toBe(404);
    expect(await env.FILES.head("ghost.txt")).toBeNull();
  });

  it("replaces when if-match names the etag that was read", async () => {
    await env.FILES.put("edit.txt", "old");
    const etag = (
      await get("https://eriz.cc/api/files/edit.txt", auth())
    ).headers.get("etag")!;
    const response = await putFile("edit.txt", "new", "", { "if-match": etag });
    expect(response.status).toBe(200);
    expect(await (await env.FILES.get("edit.txt"))!.text()).toBe("new");
  });

  // another client saved since this one read, so its bytes must survive
  it("412s when if-match names a stale etag, writing nothing", async () => {
    await env.FILES.put("edit.txt", "first");
    const stale = (await env.FILES.head("edit.txt"))!.httpEtag;
    await env.FILES.put("edit.txt", "second");
    const response = await putFile("edit.txt", "third", "", {
      "if-match": stale,
    });
    expect(response.status).toBe(412);
    expect(await (await env.FILES.get("edit.txt"))!.text()).toBe("second");
  });

  it("sets a new expiry from ?ttl", async () => {
    await env.FILES.put("renew.txt", "x", {
      customMetadata: {
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    });
    const before = Date.now();
    const response = await putFile("renew.txt", "y", "?ttl=3600");
    expect(response.status).toBe(200);
    const { expires } = await response.json<{ expires: string }>();
    expect(Date.parse(expires)).toBeGreaterThanOrEqual(before + 3600_000);
    const object = await env.FILES.head("renew.txt");
    expect(object!.customMetadata).toEqual({
      created: "2026-01-01T00:00:00.000Z",
      expires,
    });
  });

  it("clears the expiry with ?ttl=none", async () => {
    await env.FILES.put("keep.txt", "x", {
      customMetadata: {
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    });
    const response = await putFile("keep.txt", "y", "?ttl=none");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ expires: null });
    expect((await env.FILES.head("keep.txt"))!.customMetadata).toEqual({
      created: "2026-01-01T00:00:00.000Z",
    });
  });

  it("400s a bad ttl, writing nothing", async () => {
    await env.FILES.put("bad.txt", "x");
    expect((await putFile("bad.txt", "y", "?ttl=30")).status).toBe(400);
    expect(await (await env.FILES.get("bad.txt"))!.text()).toBe("x");
  });

  it("411s without a content-length", async () => {
    await env.FILES.put("len.txt", "x");
    const response = await get(
      "https://eriz.cc/api/files/len.txt",
      auth({ method: "PUT", body: "y" }),
    );
    expect(response.status).toBe(411);
  });
});

describe("upload expiry", () => {
  it("stamps an expiry from ?ttl", async () => {
    const { name } = await uploaded("?name=t.txt&ttl=3600", "x");
    const object = await env.FILES.head(name);
    const expires = Date.parse(object!.customMetadata!.expires!);
    expect(expires).toBeGreaterThan(Date.now() + 3500_000);
  });

  it("400s a bad ttl", async () => {
    expect((await upload("?name=t.txt&ttl=30", "x")).status).toBe(400);
    expect((await upload("?name=t.txt&ttl=", "x")).status).toBe(400);
  });
});

describe("PATCH /api/files/<name> naming", () => {
  it("adds a fresh token to the new name unless exact", async () => {
    await env.FILES.put("old.txt", "x");
    const response = await patchJson("files/old.txt", { name: "new.txt" });
    expect(response.status).toBe(200);
    const { name } = await response.json<{ name: string }>();
    expect(name).toMatch(/^new-[0-9A-Za-z]{6}\.txt$/);
    expect(await env.FILES.head(name)).not.toBeNull();
    expect(await env.FILES.head("old.txt")).toBeNull();
  });

  it("400s an exact flag that is not a boolean", async () => {
    await env.FILES.put("flag.txt", "x");
    const response = await patchJson("files/flag.txt", {
      name: "x.txt",
      exact: "yes",
    });
    expect(response.status).toBe(400);
  });

  it("renames with exact, carrying its times", async () => {
    await env.FILES.put("in.txt", "x", {
      customMetadata: {
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    });
    const response = await patchJson("files/in.txt", {
      name: "out.txt",
      exact: true,
    });
    expect(response.status).toBe(200);
    const moved = await env.FILES.head("out.txt");
    expect(moved!.customMetadata).toEqual({
      created: "2026-01-01T00:00:00.000Z",
      expires: "2099-01-01T00:00:00.000Z",
    });
  });

  it("400s a new name with a '/', with or without exact", async () => {
    await env.FILES.put("stay.txt", "x");
    for (const exact of [true, false]) {
      const response = await patchJson("files/stay.txt", {
        name: "dir/stay.txt",
        exact,
      });
      expect(response.status).toBe(400);
      expect((await response.json<{ error: string }>()).error).toBe(
        "file name may not contain '/'",
      );
    }
    expect(await env.FILES.head("stay.txt")).not.toBeNull();
    expect(await env.FILES.head("dir/stay.txt")).toBeNull();
  });
});

// the hourly sweep has not run yet, so the expired object is still in r2
describe("an expired file the sweep has not deleted", () => {
  const EXPIRED = { customMetadata: { expires: "2020-01-01T00:00:00.000Z" } };

  const HELD =
    "'late.txt' belongs to an expired file and frees up within an hour";

  // the sweep deletes by name, so a new file there would go with it
  it("keeps its name taken for an exact upload", async () => {
    await env.FILES.put("late.txt", "old", EXPIRED);
    const response = await upload("?name=late.txt&exact", "new");
    expect(response.status).toBe(409);
    expect((await response.json<{ error: string }>()).error).toBe(HELD);
    expect(await (await env.FILES.get("late.txt"))!.text()).toBe("old");
  });

  it("keeps its name taken for a rename", async () => {
    await env.FILES.put("late.txt", "old", EXPIRED);
    await env.FILES.put("from.txt", "moved");
    const response = await patchJson("files/from.txt", {
      name: "late.txt",
      exact: true,
    });
    expect(response.status).toBe(409);
    expect((await response.json<{ error: string }>()).error).toBe(HELD);
    expect(await (await env.FILES.get("late.txt"))!.text()).toBe("old");
    expect(await (await env.FILES.get("from.txt"))!.text()).toBe("moved");
  });

  it("still reads as absent", async () => {
    await env.FILES.put("late.txt", "old", EXPIRED);
    const api = await get("https://eriz.cc/api/files/late.txt", auth());
    expect(api.status).toBe(404);
    expect((await get("https://f.eriz.cc/late.txt")).status).toBe(404);
  });

  it("404s a rename onto its own name", async () => {
    await env.FILES.put("late.txt", "old", EXPIRED);
    const response = await patchJson("files/late.txt", {
      name: "late.txt",
      exact: true,
    });
    expect(response.status).toBe(404);
  });
});
