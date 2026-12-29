import { describe, it, expect, beforeEach } from "vitest";
import { browse, get, env, resetStorage } from "./helpers";
import { MAX_VIEW_BYTES } from "../src/shared/limits";
import { serveMarkdown } from "../src/host/files";

beforeEach(resetStorage);

describe("markdown rendering on the file host", () => {
  it("renders a .md to html by default", async () => {
    await env.FILES.put("notes.md", "# Title\n\nsome text\n");
    const response = await browse("https://f.eriz.cc/notes.md");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/text\/html/);
    const body = await response.text();
    expect(body).toContain("<h1>Title</h1>");
    expect(body).toContain("some text");
  });

  // the plain sandbox, not escaping, is what contains a script the markdown carries
  it("serves the render under a scriptless sandbox", async () => {
    await env.FILES.put("x.md", "# hi\n");
    const response = await browse("https://f.eriz.cc/x.md");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  // marked passes raw html through, so the csp is all that stops this script
  it("keeps the scriptless sandbox on a render that carries a script", async () => {
    await env.FILES.put("s.md", "<script>alert(1)</script>\n");
    const response = await browse("https://f.eriz.cc/s.md");
    expect(await response.text()).toContain("<script>alert(1)</script>");
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("keeps the sandbox on a 304", async () => {
    await env.FILES.put("c.md", "# hi\n");
    const etag = (await browse("https://f.eriz.cc/c.md")).headers.get("etag")!;
    const response = await browse("https://f.eriz.cc/c.md", {
      headers: { "if-none-match": etag },
    });
    expect(response.status).toBe(304);
    expect(response.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("changes the etag when the deployed version changes", async () => {
    await env.FILES.put("v.md", "# hi\n");
    const request = () => new Request("https://f.eriz.cc/v.md");
    const first = await serveMarkdown(request(), env.FILES, "v.md", "one");
    const second = await serveMarkdown(request(), env.FILES, "v.md", "two");
    expect(first.headers.get("etag")).not.toBe(second.headers.get("etag"));
  });

  // the exact hljs failure that motivated rendering: intraword underscores must
  // not become emphasis, as commonmark leaves them literal
  it("does not italicize intraword underscores", async () => {
    await env.FILES.put("u.md", "KEY_ID and on_canonical_flag stay literal\n");
    const body = await browse("https://f.eriz.cc/u.md").then((r) => r.text());
    expect(body).not.toContain("<em>");
    expect(body).toContain("KEY_ID");
  });

  it("serves the raw source under ?raw", async () => {
    await env.FILES.put("notes.md", "# Title\n");
    const response = await browse("https://f.eriz.cc/notes.md?raw");
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toBe("# Title\n");
    expect(body).not.toContain("<h1>");
    // the raw file host keeps its allow-scripts sandbox
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts",
    );
  });

  // rendering buffers the body, so a .md past the renderable ceiling streams raw
  it("streams an oversized .md as raw instead of rendering", async () => {
    await env.FILES.put("big.md", "# h\n" + "a".repeat(MAX_VIEW_BYTES));
    const response = await browse("https://f.eriz.cc/big.md");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts",
    );
    const body = await response.text();
    expect(body.startsWith("# h\n")).toBe(true);
    expect(body).not.toContain("<h1>");
  });

  it("sends an etag and 304s a matching if-none-match", async () => {
    await env.FILES.put("e.md", "# hi\n");
    const first = await browse("https://f.eriz.cc/e.md");
    const etag = first.headers.get("etag") ?? "";
    expect(etag).toMatch(/^"md-/);

    const second = await browse("https://f.eriz.cc/e.md", {
      headers: { "if-none-match": etag },
    });
    expect(second.status).toBe(304);
    expect(await second.text()).toBe("");
    expect(second.headers.get("etag")).toBe(etag);
  });

  it("404s a missing .md rather than rendering an empty page", async () => {
    const response = await browse("https://f.eriz.cc/missing.md");
    expect(response.status).toBe(404);
  });

  it("404s an expired .md", async () => {
    await env.FILES.put("old.md", "# hi\n", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    expect((await browse("https://f.eriz.cc/old.md")).status).toBe(404);
  });

  // a replace landing between the head and the get must not get buffered
  it("streams raw when the body fetched is over the cap the head passed", async () => {
    await env.FILES.put("swap.md", "# h\n" + "a".repeat(MAX_VIEW_BYTES));
    const bucket = {
      head: async (key: string) => {
        const head = await env.FILES.head(key);
        return head && Object.defineProperty(head, "size", { value: 4 });
      },
      get: (key: string, options?: R2GetOptions) => env.FILES.get(key, options),
    } as unknown as R2Bucket;
    const request = new Request("https://f.eriz.cc/swap.md");
    const response = await serveMarkdown(request, bucket, "swap.md", "v");
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts",
    );
    expect((await response.text()).startsWith("# h\n")).toBe(true);
  });

  it("leaves a non-markdown file untouched", async () => {
    await env.FILES.put("a.txt", "plain");
    const response = await get("https://f.eriz.cc/a.txt");
    expect(await response.text()).toBe("plain");
    // serveFile path, not the render's scriptless sandbox
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts",
    );
  });

  it("gives a client that does not ask for html the raw source", async () => {
    await env.FILES.put("plain.md", "# hi\n");
    const response = await get("https://f.eriz.cc/plain.md");
    expect(await response.text()).toBe("# hi\n");
    expect(response.headers.get("vary")).toBe("accept");
  });
});
