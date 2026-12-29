import { describe, it, expect, beforeEach } from "vitest";
import { get, env, resetStorage } from "./helpers";

beforeEach(resetStorage);

describe("method guard", () => {
  it("rejects POST with 405", async () => {
    const response = await get("https://eriz.cc/anything", { method: "POST" });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });

  it("allows GET", async () => {
    const response = await get("https://eriz.cc/");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });

  it("allows HEAD", async () => {
    const response = await get("https://eriz.cc/", { method: "HEAD" });
    expect(response.status).toBe(302);
  });
});

describe("www redirect", () => {
  it("301s www to the apex, preserving path and query", async () => {
    const response = await get("https://www.eriz.cc/abc?x=1");
    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("https://eriz.cc/abc?x=1");
  });

  it("does not redirect the apex", async () => {
    const response = await get("https://eriz.cc/abc");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });
});

describe("static routes", () => {
  it("serves a disallow-all robots.txt", async () => {
    const response = await get("https://eriz.cc/robots.txt");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/text\/plain/);
    expect(await response.text()).toBe("User-agent: *\nDisallow: /\n");
  });

  it("redirects the root to the portfolio", async () => {
    const response = await get("https://eriz.cc/");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });

  it("redirects an unknown slug to the portfolio", async () => {
    const response = await get("https://eriz.cc/does-not-exist");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });

  it("redirects a multi-segment path to the portfolio", async () => {
    const response = await get("https://eriz.cc/a/b/c");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });
});

describe("slug resolution", () => {
  it("302s a known slug to its target", async () => {
    await env.LINKS.put("gh", "https://github.com/erics118");
    const response = await get("https://eriz.cc/gh");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://github.com/erics118",
    );
  });

  it("tolerates a trailing slash", async () => {
    await env.LINKS.put("gh2", "https://github.com/erics118");
    const response = await get("https://eriz.cc/gh2/");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://github.com/erics118",
    );
  });

  it("ignores query strings when looking up the slug", async () => {
    await env.LINKS.put("gh3", "https://github.com/erics118");
    const response = await get("https://eriz.cc/gh3?utm=x");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(
      "https://github.com/erics118",
    );
  });

  it("falls back to the portfolio when the stored value is not a valid url", async () => {
    await env.LINKS.put("bad1", "not a url");
    const response = await get("https://eriz.cc/bad1");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });

  it("falls back to the portfolio rather than emitting a javascript: location", async () => {
    await env.LINKS.put("bad2", "javascript:alert(1)");
    const response = await get("https://eriz.cc/bad2");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });

  // kv throws on a key over 512 bytes, which used to surface as a 500
  it("sends a path too long to be a slug to the portfolio", async () => {
    const response = await get(`https://eriz.cc/${"a".repeat(513)}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });

  it("still resolves a slug at kv's 512-byte limit", async () => {
    await env.LINKS.put("a".repeat(512), "https://example.com/long");
    const response = await get(`https://eriz.cc/${"a".repeat(512)}`);
    expect(response.headers.get("location")).toBe("https://example.com/long");
  });

  // guards the invariant that multi-segment keys are never reachable as links
  it("does not resolve a multi-segment key even when it exists in KV", async () => {
    await env.LINKS.put("a/b", "https://example.com/leak");
    const response = await get("https://eriz.cc/a/b");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://ericzshen.com/");
  });
});

describe("file host key-shape guard", () => {
  // decoded key with a '/' is rejected read-side, so it 404s rather than 500ing
  it("404s a decoded key containing '/'", async () => {
    const response = await get("https://f.eriz.cc/a%2Fb");
    expect(response.status).toBe(404);
  });

  it("404s a path with '/' even when r2 holds that key", async () => {
    await env.FILES.put("a/b.txt", "hidden");
    await env.FILES.put("a/index.html", "hidden");
    for (const path of ["a/b.txt", "a/", "a"]) {
      expect((await get(`https://f.eriz.cc/${path}`)).status).toBe(404);
    }
  });

  it("still serves a well-formed key", async () => {
    await env.FILES.put("ok.txt", "hi");
    const response = await get("https://f.eriz.cc/ok.txt");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("hi");
  });
});
