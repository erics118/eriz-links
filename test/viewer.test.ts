import { describe, it, expect, beforeEach } from "vitest";
import { browse, get, env, resetStorage } from "./helpers";
import { contentType, isText } from "../src/host/mime";
import { serveViewer } from "../src/host/viewer";
import { MAX_VIEW_BYTES } from "../src/shared/limits";

beforeEach(resetStorage);

async function putText(
  key: string,
  text: string,
  type = "text/plain; charset=utf-8",
): Promise<void> {
  await env.FILES.put(key, text, { httpMetadata: { contentType: type } });
}

const nonceOf = (html: string) => /<style nonce="([^"]+)"/.exec(html)?.[1];
const gutterOf = (html: string) =>
  /<pre class="gutter"[^>]*>([\s\S]*?)<\/pre>/.exec(html)?.[1];
// the newline after the tag is the one the parser drops
const codeOf = (html: string) =>
  /<pre class="code"[^>]*>\n([\s\S]*?)<\/pre>/.exec(html)?.[1];
const languageOf = (html: string) =>
  /<pre class="code"[^>]*data-language="([^"]*)"/.exec(html)?.[1];

describe("text files on the file host", () => {
  it("shows a browser the viewer", async () => {
    await putText("main.py", "print('hi')\n");
    const response = await browse("https://f.eriz.cc/main.py");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(response.headers.get("vary")).toBe("accept");
    const html = await response.text();
    expect(html).toContain('data-language="python"');
    expect(html).toContain("print('hi')");
    expect(html).toContain("<title>main.py</title>");
  });

  it("gives curl the raw bytes", async () => {
    await putText("main.py", "print('hi')\n");
    const response = await get("https://f.eriz.cc/main.py");
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("vary")).toBe("accept");
    expect(await response.text()).toBe("print('hi')\n");
  });

  it("gives a browser the bytes under ?raw", async () => {
    await putText("main.py", "x = 1\n");
    const response = await browse("https://f.eriz.cc/main.py?raw");
    expect(await response.text()).toBe("x = 1\n");
  });

  it("serves an attachment under ?download, named for the file", async () => {
    await putText("my notes.txt", "x");
    const response = await browse("https://f.eriz.cc/my%20notes.txt?download");
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''my%20notes.txt",
    );
    expect(await response.text()).toBe("x");
  });

  it("escapes the text and the title", async () => {
    await putText("a<b>.txt", "<script>alert(1)</script>");
    const response = await browse(
      `https://f.eriz.cc/${encodeURIComponent("a<b>.txt")}`,
    );
    const html = await response.text();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("<title>a&lt;b&gt;.txt</title>");
    expect(html).not.toContain("<script>alert(1)");
  });

  it("runs only its own nonced script and style", async () => {
    await putText("a.txt", "x");
    const response = await browse("https://f.eriz.cc/a.txt");
    expect(response.headers.get("content-security-policy")).toMatch(
      /^default-src 'none'; script-src 'nonce-[^']+'; style-src 'nonce-[^']+'; /,
    );
  });

  // a page whose tags carry another nonce than the header runs no script at all
  it("puts the header's nonce on its script and style tags", async () => {
    await putText("a.txt", "x");
    const response = await browse("https://f.eriz.cc/a.txt");
    const csp = response.headers.get("content-security-policy")!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    const html = await response.text();
    expect(html).toContain(`<style nonce="${nonce}">`);
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(csp).toContain(`style-src 'nonce-${nonce}'`);
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it("uses a fresh nonce per response", async () => {
    await putText("a.txt", "x");
    const first = nonceOf(
      await (await browse("https://f.eriz.cc/a.txt")).text(),
    );
    const second = nonceOf(
      await (await browse("https://f.eriz.cc/a.txt")).text(),
    );
    expect(first).toBeTruthy();
    expect(first).not.toBe(second);
  });

  it("does not cache", async () => {
    await putText("a.txt", "x");
    const response = await browse("https://f.eriz.cc/a.txt");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  // pins the replacer function: a literal string replacement would treat these
  // as substitution patterns
  it("shows a body containing $& and $1 verbatim", async () => {
    await putText("cost.txt", "cost is $& and $1 and $`\n");
    const html = await (await browse("https://f.eriz.cc/cost.txt")).text();
    expect(codeOf(html)).toBe("cost is $&amp; and $1 and $`\n");
  });

  // a file must not reach the real nonce or a later splice by naming a token
  it("leaves tokens in the body and the name unfilled", async () => {
    await putText(
      "__GUTTER__.py",
      "__NONCE__ __BODY__ __LANGUAGE__ __TITLE__\none\n",
    );
    const html = await (await browse("https://f.eriz.cc/__GUTTER__.py")).text();
    expect(codeOf(html)).toBe(
      "__NONCE__ __BODY__ __LANGUAGE__ __TITLE__\none\n",
    );
    expect(gutterOf(html)).toBe("1\n2");
    expect(html).toContain("<h1>__GUTTER__.py</h1>");
    const nonce = nonceOf(html)!;
    expect(html.split(nonce).length - 1).toBe(2);
  });

  // assertInlinable only catches a literal </script, so parse the real page:
  // a bundle that opened an escaped script state would swallow the template
  it("parses as exactly one script element holding the whole bundle", async () => {
    await putText("main.py", "x = 1\n");
    let scripts = 0;
    let text = "";
    await new HTMLRewriter()
      .on("script", {
        element() {
          scripts++;
        },
        text(chunk) {
          text += chunk.text;
        },
      })
      .transform(await browse("https://f.eriz.cc/main.py"))
      .text();
    expect(scripts).toBe(1);
    expect(text).toContain('hljs.registerLanguage("ocaml"');
    expect(text).toContain('getElementById("copy")');
  });

  it("keeps a body's own leading whitespace", async () => {
    await putText("lead.txt", "  indented\n");
    const html = await (await browse("https://f.eriz.cc/lead.txt")).text();
    expect(codeOf(html)).toBe("  indented\n");
  });

  it("links raw and download relative to the file", async () => {
    await putText("a.txt", "x");
    const html = await (await browse("https://f.eriz.cc/a.txt")).text();
    expect(html).toContain('href="?raw"');
    expect(html).toContain('href="?download"');
  });

  it("ships the highlighter and the language for a known extension", async () => {
    await putText("main.py", "print('hi')\n");
    const html = await (await browse("https://f.eriz.cc/main.py")).text();
    expect(languageOf(html)).toBe("python");
    expect(html).toContain("hljs.registerLanguage");
  });

  it("maps the extension case-insensitively", async () => {
    await putText("MAIN.PY", "x\n");
    const html = await (await browse("https://f.eriz.cc/MAIN.PY")).text();
    expect(languageOf(html)).toBe("python");
  });

  // a guess coloured logs as yaml and csv as bash, so text with no grammar stays plain
  it("ships no highlighter for text with no grammar", async () => {
    for (const name of ["a.txt", "a.log", "a.csv"]) {
      await putText(name, "2026-01-01 12:00:00 INFO started\n");
      const html = await (await browse(`https://f.eriz.cc/${name}`)).text();
      expect(languageOf(html)).toBe("");
      expect(html).not.toContain("hljs.registerLanguage");
    }
  });

  // the body is still escaped server-side, and highlighting only decorates it
  it("still escapes the body when highlighting", async () => {
    await putText("main.py", "x = '<script>'\n");
    const html = await (await browse("https://f.eriz.cc/main.py")).text();
    expect(codeOf(html)).toBe("x = '&lt;script&gt;'\n");
  });

  // a dotfile has no extension, so it is not text the viewer knows
  it("serves a dotfile raw", async () => {
    await putText(".py", "x\n");
    const response = await browse("https://f.eriz.cc/.py");
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts",
    );
    expect(await response.text()).toBe("x\n");
  });

  it("numbers every line, with no extra number for a trailing newline", async () => {
    const cases: [string, string][] = [
      ["one\ntwo\nthree\n", "1\n2\n3"],
      ["one\ntwo", "1\n2"],
      ["only", "1"],
      // the html parser turns a lone cr and a crlf into one line break each
      ["a\rb\rc\r", "1\n2\n3"],
      ["a\r\nb\r\n", "1\n2"],
    ];
    for (const [text, gutter] of cases) {
      await putText("lines.txt", text);
      const html = await (await browse("https://f.eriz.cc/lines.txt")).text();
      expect(gutterOf(html)).toBe(gutter);
    }
  });

  it("serves a file over the view cap raw, even to a browser", async () => {
    await putText("big.txt", "a".repeat(MAX_VIEW_BYTES + 1));
    const response = await browse("https://f.eriz.cc/big.txt");
    expect(response.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8",
    );
  });

  it("leaves html to run as a page under the sandbox", async () => {
    await putText("page.html", "<p>hi</p>", "text/html; charset=utf-8");
    const response = await browse("https://f.eriz.cc/page.html");
    expect(await response.text()).toBe("<p>hi</p>");
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts",
    );
  });

  // the size is checked on the body fetched, so a swap cannot slip a big one in
  it("reads a text file with one get and no head", async () => {
    await putText("one.txt", "x\n");
    const calls: string[] = [];
    const bucket = {
      head: (key: string) => (calls.push("head"), env.FILES.head(key)),
      get: (key: string, options?: R2GetOptions) => (
        calls.push("get"),
        env.FILES.get(key, options)
      ),
    } as unknown as R2Bucket;
    const response = await serveViewer(
      new Request("https://f.eriz.cc/one.txt"),
      bucket,
      "one.txt",
    );
    expect(response.status).toBe(200);
    expect(calls).toEqual(["get"]);
  });

  it("404s a missing or expired text file", async () => {
    expect((await browse("https://f.eriz.cc/none.txt")).status).toBe(404);
    await env.FILES.put("old.txt", "x", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    expect((await browse("https://f.eriz.cc/old.txt")).status).toBe(404);
    expect((await get("https://f.eriz.cc/old.txt")).status).toBe(404);
  });
});

describe("content types", () => {
  it("serves code as plain text and htm as a page", () => {
    expect(contentType("a.py")).toBe("text/plain; charset=utf-8");
    expect(contentType("a.htm")).toBe("text/html; charset=utf-8");
    expect(contentType("a.weird")).toBe("application/octet-stream");
  });

  // the table is a plain object, so its inherited keys must not count
  it("gives an extension named for an object property no type", () => {
    for (const ext of [
      "constructor",
      "toString",
      "__proto__",
      "hasOwnProperty",
    ]) {
      expect(contentType(`a.${ext}`)).toBe("application/octet-stream");
    }
    expect(isText("a.constructor")).toBe(false);
  });

  it("counts any text but html as viewable", () => {
    expect(isText("a.py")).toBe(true);
    expect(isText("a.json")).toBe(true);
    expect(isText("a.md")).toBe(true);
    expect(isText("a.html")).toBe(false);
    expect(isText("a.png")).toBe(false);
    expect(isText("Makefile")).toBe(false);
  });
});
