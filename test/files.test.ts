import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { get, env, resetStorage } from "./helpers";
import { serveFile } from "../src/host/files";
import { contentType } from "../src/host/mime";

beforeEach(resetStorage);

describe("file serving", () => {
  it("serves an object with its stored content type", async () => {
    await env.FILES.put("hello.txt", "hello world", {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    });

    const response = await get("https://f.eriz.cc/hello.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe("no-cache");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(await response.text()).toBe("hello world");
  });

  it("serves a HEAD request", async () => {
    await env.FILES.put("head.txt", "hello world");
    const response = await get("https://f.eriz.cc/head.txt", {
      method: "HEAD",
    });
    expect(response.status).toBe(200);
  });

  it("serves a zero-byte object", async () => {
    await env.FILES.put("empty.txt", "");
    const response = await get("https://f.eriz.cc/empty.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("0");
  });

  it("404s a missing object", async () => {
    const response = await get("https://f.eriz.cc/nope.txt");
    expect(response.status).toBe(404);
  });

  it("404s an empty file name", async () => {
    const response = await get("https://f.eriz.cc/");
    expect(response.status).toBe(404);
  });

  it("decodes percent-escaped names", async () => {
    await env.FILES.put("my file.txt", "spaced");
    const response = await get("https://f.eriz.cc/my%20file.txt");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("spaced");
  });

  it("404s a malformed percent-escape instead of 500ing", async () => {
    const response = await get("https://f.eriz.cc/%ZZ");
    expect(response.status).toBe(404);
  });
});

// hono drops a HEAD response's body, so an opened r2 stream would only leak
describe("public HEAD", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("answers from metadata on every view, never calling get", async () => {
    await env.FILES.put("head.txt", "hello world", {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    });
    await env.FILES.put("head.md", "# hi");
    await env.FILES.put("head.bin", "0123456789");
    const fetches = vi.spyOn(env.FILES, "get");
    const cases: [string, Record<string, string>][] = [
      ["head.bin", {}],
      ["head.bin?download", {}],
      ["head.txt", {}],
      ["head.txt", { accept: "text/html" }],
      ["head.md", { accept: "text/html" }],
      ["head.bin", { range: "bytes=2-5" }],
    ];
    for (const [path, headers] of cases) {
      const response = await get(`https://f.eriz.cc/${path}`, {
        method: "HEAD",
        headers,
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("");
    }
    expect(fetches).not.toHaveBeenCalled();
  });

  it("sends the headers a get would, with the full length", async () => {
    await env.FILES.put("same.bin", "0123456789");
    const full = await get("https://f.eriz.cc/same.bin");
    const head = await get("https://f.eriz.cc/same.bin", { method: "HEAD" });
    expect([...head.headers]).toEqual([...full.headers]);
    expect(head.headers.get("content-length")).toBe("10");
  });

  it("applies the conditional headers", async () => {
    await env.FILES.put("cond.bin", "x");
    const etag = (await env.FILES.head("cond.bin"))!.httpEtag;
    const status = async (headers: Record<string, string>) =>
      (await get("https://f.eriz.cc/cond.bin", { method: "HEAD", headers }))
        .status;
    expect(await status({ "if-none-match": etag })).toBe(304);
    expect(await status({ "if-none-match": '"other"' })).toBe(200);
    expect(await status({ "if-match": '"other"' })).toBe(412);
    expect(await status({ "if-match": etag })).toBe(200);
    expect(
      await status({ "if-unmodified-since": "Thu, 01 Jan 2015 00:00:00 GMT" }),
    ).toBe(412);
    expect(
      await status({ "if-modified-since": "Fri, 01 Jan 2100 00:00:00 GMT" }),
    ).toBe(304);
  });

  it("404s a missing or expired file", async () => {
    await env.FILES.put("old.bin", "x", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    for (const name of ["none.bin", "old.bin"]) {
      const response = await get(`https://f.eriz.cc/${name}`, {
        method: "HEAD",
      });
      expect(response.status).toBe(404);
    }
  });
});

// a body nobody reads holds its r2 stream open until cancelled
describe("discarded bodies", () => {
  // the real bucket, with every body's cancel recorded
  function watched(): { bucket: R2Bucket; cancelled: () => number } {
    let cancelled = 0;
    const bucket = {
      head: (key: string) => env.FILES.head(key),
      get: async (key: string, options?: R2GetOptions) => {
        const object = await env.FILES.get(key, options);
        if (object && "body" in object) {
          const cancel = object.body.cancel.bind(object.body);
          object.body.cancel = (reason?: unknown) => {
            cancelled += 1;
            return cancel(reason);
          };
        }
        return object;
      },
    } as unknown as R2Bucket;
    return { bucket, cancelled: () => cancelled };
  }

  const request = (headers: Record<string, string> = {}) =>
    new Request("https://f.eriz.cc/x", { headers });

  it("cancels an expired file's body", async () => {
    await env.FILES.put("old.bin", "x", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    const { bucket, cancelled } = watched();
    expect((await serveFile(request(), bucket, "old.bin")).status).toBe(404);
    expect(cancelled()).toBe(1);
  });

  it("cancels the body behind a 416", async () => {
    await env.FILES.put("short.bin", "0123456789");
    const { bucket, cancelled } = watched();
    const response = await serveFile(
      request({ range: "bytes=100-200" }),
      bucket,
      "short.bin",
    );
    expect(response.status).toBe(416);
    expect(cancelled()).toBe(1);
  });

  it("cancels the ranged body a stale if-range discards", async () => {
    await env.FILES.put("resume.bin", "0123456789");
    const { bucket, cancelled } = watched();
    const response = await serveFile(
      request({ range: "bytes=2-5", "if-range": '"stale"' }),
      bucket,
      "resume.bin",
    );
    expect(response.status).toBe(200);
    expect(cancelled()).toBe(1);
    expect(await response.text()).toBe("0123456789");
  });
});

describe("the apex no longer serves files or snippets", () => {
  // old links to eriz.cc/f/<name> keep working
  it("301s /f/<name> to the file host, path and query as sent", async () => {
    const cases: [string, string][] = [
      ["/f/x.txt", "https://f.eriz.cc/x.txt"],
      ["/f/my%20file.txt?download", "https://f.eriz.cc/my%20file.txt?download"],
    ];
    for (const [path, location] of cases) {
      const response = await get(`https://eriz.cc${path}`);
      expect(response.status).toBe(301);
      expect(response.headers.get("location")).toBe(location);
    }
  });

  it("treats /p/ paths as unknown links", async () => {
    const response = await get("https://eriz.cc/p/abc123");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });
});

describe("plus in file names", () => {
  it("serves a name ending in '+' inline at its encoded path", async () => {
    await env.FILES.put("c++", "source");
    const response = await get("https://f.eriz.cc/c%2B%2B");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.text()).toBe("source");
  });

  // '+' is an ordinary key character now, never a download marker
  it("treats a trailing '+' as part of the key", async () => {
    await env.FILES.put("plus+", "raw");
    const response = await get("https://f.eriz.cc/plus+");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.text()).toBe("raw");
  });

  it("404s a key that does not exist", async () => {
    const response = await get("https://f.eriz.cc/+");
    expect(response.status).toBe(404);
  });
});

describe("conditional and range requests", () => {
  it("returns 304 when the etag matches", async () => {
    await env.FILES.put("etag.txt", "cached");

    const first = await get("https://f.eriz.cc/etag.txt");
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();

    const second = await get("https://f.eriz.cc/etag.txt", {
      headers: { "if-none-match": etag! },
    });
    expect(second.status).toBe(304);
  });

  it("returns 412 when if-match fails", async () => {
    await env.FILES.put("match.txt", "cached");

    const response = await get("https://f.eriz.cc/match.txt", {
      headers: { "if-match": '"deadbeef"' },
    });
    expect(response.status).toBe(412);
  });

  it("returns 206 with a content-range for a byte range", async () => {
    await env.FILES.put("range.txt", "0123456789");

    const response = await get("https://f.eriz.cc/range.txt", {
      headers: { range: "bytes=2-5" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(response.headers.get("content-length")).toBe("4");
    expect(await response.text()).toBe("2345");
  });

  it("returns 206 for a suffix range", async () => {
    await env.FILES.put("suffix.txt", "0123456789");

    const response = await get("https://f.eriz.cc/suffix.txt", {
      headers: { range: "bytes=-3" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 7-9/10");
    expect(await response.text()).toBe("789");
  });

  it("returns 200 for a full-length range", async () => {
    await env.FILES.put("full.txt", "0123456789");

    const response = await get("https://f.eriz.cc/full.txt", {
      headers: { range: "bytes=0-9" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-range")).toBeNull();
  });

  it("returns 416 for a range that starts past the end", async () => {
    await env.FILES.put("short.txt", "0123456789");

    const response = await get("https://f.eriz.cc/short.txt", {
      headers: { range: "bytes=100-200" },
    });
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe("bytes */10");
  });

  // the local r2 clamps a bad range, so stand in for production's throw
  it("416s a start past the end when r2 throws on the range", async () => {
    await env.FILES.put("throws.txt", "0123456789");
    const bucket = {
      get: (key: string, options?: R2GetOptions) => {
        if (options?.range) throw new Error("invalid range");
        return env.FILES.get(key, options);
      },
    } as unknown as R2Bucket;
    const request = (range: string) =>
      new Request("https://f.eriz.cc/throws.txt", { headers: { range } });

    const past = await serveFile(request("bytes=100-"), bucket, "throws.txt");
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */10");

    const empty = await serveFile(request("bytes=-0"), bucket, "throws.txt");
    expect(empty.status).toBe(200);
    expect(await empty.text()).toBe("0123456789");
  });

  // the local r2 clamps a range end, so stand in for one that reports it as asked
  it("clamps a range end past the object to its last byte", async () => {
    await env.FILES.put("clamp.txt", "0123456789");
    const bucket = {
      get: async (key: string, options?: R2GetOptions) => {
        const object = await env.FILES.get(key, options);
        if (object && options?.range) {
          Object.defineProperty(object, "range", {
            value: { offset: 5, length: 96 },
          });
        }
        return object;
      },
    } as unknown as R2Bucket;
    const request = new Request("https://f.eriz.cc/clamp.txt", {
      headers: { range: "bytes=5-100" },
    });
    const response = await serveFile(request, bucket, "clamp.txt");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 5-9/10");
    expect(response.headers.get("content-length")).toBe("5");
    expect(await response.text()).toBe("56789");
  });

  it("404s an expired file on a conditional or resumed request", async () => {
    await env.FILES.put("old.txt", "0123456789", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    const etag = (await env.FILES.head("old.txt"))!.httpEtag;
    const conditional = await get("https://f.eriz.cc/old.txt", {
      headers: { "if-none-match": etag },
    });
    expect(conditional.status).toBe(404);
    const resumed = await get("https://f.eriz.cc/old.txt", {
      headers: { range: "bytes=2-5", "if-range": '"stale"' },
    });
    expect(resumed.status).toBe(404);
  });

  it("honours a matching if-range with a 206", async () => {
    await env.FILES.put("resume.txt", "0123456789");
    const etag = (await get("https://f.eriz.cc/resume.txt")).headers.get(
      "etag",
    )!;

    const response = await get("https://f.eriz.cc/resume.txt", {
      headers: { range: "bytes=2-5", "if-range": etag },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await response.text()).toBe("2345");
  });

  // a stale if-range after an overwrite must serve the whole object, not splice
  it("serves the full 200 when if-range no longer matches", async () => {
    await env.FILES.put("resume.txt", "0123456789");
    const stale = (await get("https://f.eriz.cc/resume.txt")).headers.get(
      "etag",
    )!;
    await env.FILES.put("resume.txt", "ABCDEFGHIJ");

    const response = await get("https://f.eriz.cc/resume.txt", {
      headers: { range: "bytes=2-5", "if-range": stale },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-range")).toBeNull();
    expect(await response.text()).toBe("ABCDEFGHIJ");
  });
});

describe("downloads", () => {
  // rfc 5987 leaves these five out of attr-char, and ' delimits filename*
  it("percent-encodes the characters encodeURIComponent leaves raw", async () => {
    await env.FILES.put("it's (a)!*.txt", "x");
    const response = await get(
      `https://f.eriz.cc/${encodeURIComponent("it's (a)!*.txt")}?download`,
    );
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''it%27s%20%28a%29%21%2A.txt",
    );
  });
});

describe("content types", () => {
  it("plays common audio and video formats instead of downloading them", () => {
    expect(contentType("a.webm")).toBe("video/webm");
    expect(contentType("a.ogg")).toBe("audio/ogg");
    expect(contentType("a.m4a")).toBe("audio/mp4");
    expect(contentType("a.flac")).toBe("audio/flac");
  });
});

describe("sandbox headers", () => {
  function expectSandboxed(response: Response) {
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts",
    );
  }

  it("sets sandbox headers on a normal 200 response", async () => {
    await env.FILES.put("sandbox-200.txt", "hello");
    const response = await get("https://f.eriz.cc/sandbox-200.txt");
    expect(response.status).toBe(200);
    expectSandboxed(response);
  });

  it("sets sandbox headers on a 206 partial response", async () => {
    await env.FILES.put("sandbox-206.txt", "0123456789");
    const response = await get("https://f.eriz.cc/sandbox-206.txt", {
      headers: { range: "bytes=2-5" },
    });
    expect(response.status).toBe(206);
    expectSandboxed(response);
  });

  it("sets sandbox headers on a 304 conditional response", async () => {
    await env.FILES.put("sandbox-304.txt", "cached");
    const first = await get("https://f.eriz.cc/sandbox-304.txt");
    const etag = first.headers.get("etag");

    const response = await get("https://f.eriz.cc/sandbox-304.txt", {
      headers: { "if-none-match": etag! },
    });
    expect(response.status).toBe(304);
    expectSandboxed(response);
  });

  // a missing file is served by notFound, which stays script-free: an error
  // page has nothing to run
  it("sets a script-free sandbox on a 404 for a missing file", async () => {
    const response = await get("https://f.eriz.cc/sandbox-missing.txt");
    expect(response.status).toBe(404);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
  });

  // pdf is exempt so the built-in viewer renders inline; a sandbox would force a
  // download, and nosniff already blocks a mislabeled html-as-pdf
  it("omits the sandbox on a pdf but keeps nosniff", async () => {
    await env.FILES.put("render.pdf", "pdf bytes", {
      httpMetadata: { contentType: "application/pdf" },
    });
    const response = await get("https://f.eriz.cc/render.pdf");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBeNull();
  });

  // on the isolated file origin html and svg run scripts under allow-scripts,
  // reaching neither /admin, /api nor f.eriz.cc itself
  it("runs scripts under the sandbox on html", async () => {
    await env.FILES.put("page.html", "<h1>hi</h1>", {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });
    const response = await get("https://f.eriz.cc/page.html");
    expectSandboxed(response);
  });

  it("runs scripts under the sandbox on svg", async () => {
    await env.FILES.put("art.svg", "<svg></svg>", {
      httpMetadata: { contentType: "image/svg+xml" },
    });
    const response = await get("https://f.eriz.cc/art.svg");
    expectSandboxed(response);
  });
});
