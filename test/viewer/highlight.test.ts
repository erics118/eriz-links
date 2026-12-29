import { describe, it, expect, beforeEach, vi } from "vitest";
import { renderViewerPage } from "../../src/host/viewer-page";
import PAGE from "../../src/host/viewer/page.html?raw";
import SCRIPT from "../../src/host/viewer/app.js?raw";
import STYLE from "../../src/host/viewer/style.css?raw";
import HLJS from "../../src/host/viewer/highlight.min.js?raw";
import HLJS_OCAML from "../../src/host/viewer/highlight-ocaml.min.js?raw";

// the assets src/host/viewer.ts passes, in the same order
const ASSETS = {
  page: PAGE,
  style: STYLE,
  script: SCRIPT,
  highlighter: `${HLJS}\n${HLJS_OCAML}`,
};

// the server's own render, so the markup, escaping and script order are the real ones
// innerHTML leaves the page's script inert, and mount runs it
function render(text: string, language: string | null): void {
  const html = renderViewerPage(ASSETS, "test-nonce", "sample", text, language);
  document.body.innerHTML = /<body>([\s\S]*)<\/body>/.exec(html)?.[1] ?? "";
}

function mount(text: string, language: string | null): void {
  render(text, language);
  // indirect eval, so the bundle's top-level `var hljs` lands on the global the
  // way it does in a real <script>. new Function() would scope it to the call.
  globalThis.eval(document.querySelector("script")!.textContent);
}

const code = () => document.getElementById("code")!;
const button = () => document.getElementById("copy") as HTMLButtonElement;

let copied: string[];

beforeEach(() => {
  copied = [];
  // the bundle registers itself on the global and would otherwise leak into the
  // test that asserts the script copes without it
  delete (globalThis as { hljs?: unknown }).hljs;
  Object.defineProperty(globalThis.navigator, "clipboard", {
    value: {
      writeText: vi.fn((t: string) => (copied.push(t), Promise.resolve())),
    },
    configurable: true,
  });
});

describe("the viewer's highlighting", () => {
  it("wraps tokens in spans when a language is set", () => {
    mount("def main():\n", "python");
    expect(code().querySelector(".hljs-keyword")).not.toBeNull();
  });

  // the risk of layering a highlighter over server-rendered text: copy reads
  // textContent, and spans must not change what that returns
  it("leaves textContent byte-identical to the source", () => {
    const source = "def main():\n    return '<b>' + \"x\" & 1\n";
    mount(source, "python");
    expect(code().querySelector("span")).not.toBeNull();
    expect(code().textContent).toBe(source);
  });

  // the parser drops one newline after <pre>, which must be the template's
  it("keeps a body's leading newline", () => {
    const source = "\nfoo\nbar\n";
    mount(source, "python");
    expect(code().textContent).toBe(source);
  });

  it("copies the plain source, not the highlighted markup", async () => {
    const source = "def main():\n    pass\n";
    mount(source, "python");
    button().click();
    await new Promise((r) => setTimeout(r, 0));
    expect(copied).toEqual([source]);
    expect(copied[0]).not.toContain("<span");
  });

  it("highlights ocaml, which rides on top of the common bundle", () => {
    mount("let x = 1\n", "ocaml");
    expect(code().querySelector(".hljs-keyword")).not.toBeNull();
  });

  it("leaves the text alone when no language is set", () => {
    const source = "just text\n";
    mount(source, null);
    expect(code().querySelector("span")).toBeNull();
    expect(code().textContent).toBe(source);
  });

  // the script has to cope with a language it cannot satisfy rather than throwing
  it("does not throw when a language is set but the highlighter is absent", () => {
    render("x = 1\n", "python");
    expect(() => globalThis.eval(SCRIPT)).not.toThrow();
    expect(code().textContent).toBe("x = 1\n");
  });

  // an unbundled language makes hljs.highlight throw; the throw must not abort the
  // script before the copy handler is wired, and the text must still be shown
  it("keeps the copy button working when the grammar makes highlighting throw", async () => {
    const source = "def main():\n    pass\n";
    mount(source, "no-such-language");
    expect(code().textContent).toBe(source);
    button().click();
    await new Promise((r) => setTimeout(r, 0));
    expect(copied).toEqual([source]);
  });
});
