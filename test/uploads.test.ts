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
import { jwksFetcher, makeKey, signJwt, type TestKey } from "./jwt";
import type { StartUploadResponse } from "../src/shared/api-types";

// must match the bindings in vitest.config.ts
const JWKS_URL = "https://access.test/cdn-cgi/access/certs";
const MIB = 1024 * 1024;

let key: TestKey;
let token: string;
let realFetch: typeof fetch;

beforeAll(async () => {
  key = await makeKey("k1");
  const now = Math.floor(Date.now() / 1000);
  token = await signJwt(key, {
    aud: ["test-audience"],
    iss: "https://access.test",
    email: "dev@localhost",
    iat: now - 60,
    nbf: now - 60,
    exp: now + 3600,
  });
});

beforeEach(async () => {
  await resetStorage();
  resetJwksCache();
  realFetch = globalThis.fetch;
  globalThis.fetch = jwksFetcher(JWKS_URL, [key.jwk]).fetcher;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function api(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-access-jwt-assertion", token);
  return get(`https://eriz.cc/api/${path}`, { ...init, headers });
}

// workerd does not derive content-length for an in-process request, so set it
function sized(body: string): RequestInit {
  return {
    method: "PUT",
    headers: { "content-length": String(body.length) },
    body,
  };
}

function complete(path: string, parts: unknown): Promise<Response> {
  return api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parts }),
  });
}

async function start(query: string): Promise<StartUploadResponse> {
  const response = await api(`uploads?${query}`, { method: "POST" });
  expect(response.status).toBe(201);
  return response.json();
}

describe("multipart uploads", () => {
  it("assembles parts into one file", async () => {
    const { name, uploadId } = await start("name=big.bin&exact");
    expect(name).toBe("big.bin");
    const id = encodeURIComponent(uploadId);

    const parts: unknown[] = [];
    for (const [n, body] of [
      [1, "a".repeat(5 * MIB)],
      [2, "tail"],
    ] as const) {
      const response = await api(
        `uploads/${id}/${n}?name=big.bin`,
        sized(body),
      );
      expect(response.status).toBe(200);
      parts.push(await response.json());
    }

    const done = await complete(`uploads/${id}/complete?name=big.bin`, parts);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({
      name: "big.bin",
      url: "https://f.eriz.cc/big.bin",
      expires: null,
    });
    expect((await env.FILES.head("big.bin"))!.size).toBe(5 * MIB + 4);
  });

  it("tokenizes the name unless exact", async () => {
    const { name } = await start("name=big.bin");
    expect(name).toMatch(/^big-[0-9A-Za-z]{6}\.bin$/);
  });

  it("400s a start whose name has a '/', with or without exact", async () => {
    for (const query of ["name=a%2Fb.bin", "name=a%2Fb.bin&exact"]) {
      const response = await api(`uploads?${query}`, { method: "POST" });
      expect(response.status).toBe(400);
      expect((await response.json<{ error: string }>()).error).toBe(
        "file name may not contain '/'",
      );
    }
  });

  it("409s a start onto an existing name and 404s a replace of a missing one", async () => {
    await env.FILES.put("there.bin", "x");
    const taken = await api("uploads?name=there.bin&exact", { method: "POST" });
    expect(taken.status).toBe(409);
    const missing = await api("uploads?name=none.bin&replace", {
      method: "POST",
    });
    expect(missing.status).toBe(404);
  });

  // the sweep deletes by name, so a new file there would go with it
  it("409s a start onto an expired name the sweep has not deleted", async () => {
    await env.FILES.put("late.bin", "old", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    const response = await api("uploads?name=late.bin&exact", {
      method: "POST",
    });
    expect(response.status).toBe(409);
    expect((await response.json<{ error: string }>()).error).toBe(
      "'late.bin' belongs to an expired file and frees up within an hour",
    );
  });

  it("409s and aborts a complete onto a name an expired file took since the start", async () => {
    const { uploadId } = await start("name=late.bin&exact");
    await env.FILES.put("late.bin", "old", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    const done = await finish(uploadId, "late.bin");
    expect(done.status).toBe(409);
    expect((await done.json<{ error: string }>()).error).toBe(
      "'late.bin' belongs to an expired file and frees up within an hour",
    );
    expect(await (await env.FILES.get("late.bin"))!.text()).toBe("old");
  });

  it("replaces a file in parts, keeping its created time", async () => {
    await env.FILES.put("swap.bin", "old", {
      customMetadata: { created: "2026-01-01T00:00:00.000Z" },
    });
    const { uploadId, etag } = await start("name=swap.bin&replace");
    const id = encodeURIComponent(uploadId);
    const part: unknown = await (
      await api(`uploads/${id}/1?name=swap.bin`, sized("new"))
    ).json();
    const done = await complete(
      `uploads/${id}/complete?name=swap.bin&etag=${encodeURIComponent(etag!)}`,
      [part],
    );
    expect(done.status).toBe(200);
    const object = await env.FILES.get("swap.bin");
    expect(await object!.text()).toBe("new");
    expect(object!.customMetadata).toEqual({
      created: "2026-01-01T00:00:00.000Z",
    });
  });

  // uploads one small part, then completes with the given query
  async function finish(
    uploadId: string,
    name: string,
    query = "",
  ): Promise<Response> {
    const id = encodeURIComponent(uploadId);
    const part: unknown = await (
      await api(`uploads/${id}/1?name=${name}`, sized("new"))
    ).json();
    return complete(`uploads/${id}/complete?name=${name}${query}`, [part]);
  }

  // r2's complete is unconditional, so a file that landed mid-upload must survive
  it("409s and aborts a complete onto a name taken since the start", async () => {
    const { uploadId } = await start("name=race.bin&exact");
    const id = encodeURIComponent(uploadId);
    const part: unknown = await (
      await api(`uploads/${id}/1?name=race.bin`, sized("new"))
    ).json();
    await env.FILES.put("race.bin", "landed first");
    const path = `uploads/${id}/complete?name=race.bin`;
    expect((await complete(path, [part])).status).toBe(409);
    expect(await (await env.FILES.get("race.bin"))!.text()).toBe(
      "landed first",
    );
    // with the name free again, only the abort stops a second complete
    await env.FILES.delete("race.bin");
    expect((await complete(path, [part])).status).toBe(400);
    expect(await env.FILES.head("race.bin")).toBeNull();
  });

  it("409s a replace complete when the file changed since the start", async () => {
    await env.FILES.put("edit.bin", "v1");
    const { uploadId, etag } = await start("name=edit.bin&replace");
    await env.FILES.put("edit.bin", "v2");
    const done = await finish(
      uploadId,
      "edit.bin",
      `&etag=${encodeURIComponent(etag!)}`,
    );
    expect(done.status).toBe(409);
    expect(await (await env.FILES.get("edit.bin"))!.text()).toBe("v2");
  });

  // a replace must not bring back a file deleted or renamed mid-upload
  it("409s a replace complete when the file was deleted since the start", async () => {
    await env.FILES.put("gone.bin", "v1");
    const { uploadId, etag } = await start("name=gone.bin&replace");
    await env.FILES.delete("gone.bin");
    const done = await finish(
      uploadId,
      "gone.bin",
      `&etag=${encodeURIComponent(etag!)}`,
    );
    expect(done.status).toBe(409);
    expect(await env.FILES.head("gone.bin")).toBeNull();
  });

  it("409s a replace complete sent without the start's etag", async () => {
    await env.FILES.put("tagless.bin", "v1");
    const { uploadId } = await start("name=tagless.bin&replace");
    expect((await finish(uploadId, "tagless.bin")).status).toBe(409);
    expect(await (await env.FILES.get("tagless.bin"))!.text()).toBe("v1");
  });

  // the ttl counts from the start, so a slow transfer can outlive it
  it("410s a complete that lands after its expiry", async () => {
    const { uploadId } = await start("name=slow.bin&exact&ttl=60");
    vi.setSystemTime(Date.now() + 120_000);
    try {
      const done = await finish(uploadId, "slow.bin");
      expect(done.status).toBe(410);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the replaced file's etag and kept expiry from a replace start", async () => {
    await env.FILES.put("old.bin", "x", {
      customMetadata: {
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    });
    const started = await start("name=old.bin&replace");
    expect(started).toMatchObject({
      name: "old.bin",
      etag: (await env.FILES.head("old.bin"))!.httpEtag,
      expires: "2099-01-01T00:00:00.000Z",
    });
  });

  it("returns no etag and the new expiry from a create start", async () => {
    const before = Date.now();
    const started = await start("name=new.bin&exact&ttl=3600");
    expect(started).toMatchObject({ name: "new.bin", etag: null });
    expect(Date.parse(started.expires!)).toBeGreaterThanOrEqual(
      before + 3600_000,
    );
  });

  it("clears the expiry of a file replaced in parts with ?ttl=none", async () => {
    await env.FILES.put("swap.bin", "old", {
      customMetadata: {
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    });
    const started = await start("name=swap.bin&replace&ttl=none");
    expect(started).toMatchObject({ expires: null });
    const id = encodeURIComponent(started.uploadId);
    const part: unknown = await (
      await api(`uploads/${id}/1?name=swap.bin`, sized("new"))
    ).json();
    const done = await complete(
      `uploads/${id}/complete?name=swap.bin&etag=${encodeURIComponent(started.etag!)}`,
      [part],
    );
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ expires: null });
    expect((await env.FILES.head("swap.bin"))!.customMetadata).toEqual({
      created: "2026-01-01T00:00:00.000Z",
    });
  });

  it("400s a bad part number and 413s an oversized part", async () => {
    const { uploadId } = await start("name=p.bin&exact");
    const id = encodeURIComponent(uploadId);
    expect((await api(`uploads/${id}/0?name=p.bin`, sized("x"))).status).toBe(
      400,
    );
    const over = await api(`uploads/${id}/1?name=p.bin`, {
      method: "PUT",
      headers: { "content-length": String(50 * 1000 * 1000 + 1) },
      body: "x",
    });
    expect(over.status).toBe(413);
  });

  it("400s a complete with a malformed part list", async () => {
    const { uploadId } = await start("name=m.bin&exact");
    const response = await complete(
      `uploads/${encodeURIComponent(uploadId)}/complete?name=m.bin`,
      [{ partNumber: "1" }],
    );
    expect(response.status).toBe(400);
  });

  it("logs a completed upload as a write", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { uploadId } = await start("name=logged.bin&exact");
      expect((await finish(uploadId, "logged.bin")).status).toBe(200);
      expect(
        logs.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown),
      ).toEqual([
        {
          event: "write",
          identity: "dev@localhost",
          action: "file.complete",
          key: "logged.bin",
          ray: null,
        },
      ]);
    } finally {
      logs.mockRestore();
    }
  });

  it("404s an abort of an unknown upload id", async () => {
    const response = await api("uploads/nope?name=x.bin", {
      method: "DELETE",
    });
    expect(response.status).toBe(404);
  });

  it("400s a part sent under an unknown upload id", async () => {
    const response = await api("uploads/nope/1?name=x.bin", sized("abc"));
    expect(response.status).toBe(400);
    expect(await env.FILES.head("x.bin")).toBeNull();
  });

  it("aborts an upload", async () => {
    const { uploadId } = await start("name=gone.bin&exact");
    const response = await api(
      `uploads/${encodeURIComponent(uploadId)}?name=gone.bin`,
      { method: "DELETE" },
    );
    expect(response.status).toBe(204);
    expect(await env.FILES.head("gone.bin")).toBeNull();
  });
});
