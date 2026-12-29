import { escapeHtml } from "../shared/html";

// the viewer's bundled files, passed in so the browser tests render the real page
// without the worker's text imports
export type ViewerAssets = {
  page: string;
  style: string;
  script: string;
  highlighter: string;
};

// one number per line, splitting where the html parser does
// a trailing line ending ends the last line rather than starting an empty one, so it gets no number
export function gutterFor(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines.map((_, index) => String(index + 1)).join("\n");
}

// every token is filled in one linear pass over the untouched template
// a chained .replace() could re-match a planted token or rescan spliced-in css/js
// replacer functions, not literal strings, so a file with `$&` or `$1` is not read as a pattern
const TOKENS =
  /__NONCE__|__TITLE__|__GUTTER__|__BODY__|__LANGUAGE__|\/\* __STYLE__ \*\/|\/\* __SCRIPT__ \*\//g;

export function renderViewerPage(
  assets: ViewerAssets,
  nonce: string,
  title: string,
  text: string,
  language: string | null,
): string {
  const values = new Map([
    ["__NONCE__", nonce],
    ["__TITLE__", escapeHtml(title)],
    ["__GUTTER__", gutterFor(text)],
    ["__BODY__", escapeHtml(text)],
    ["__LANGUAGE__", language ?? ""],
    ["/* __STYLE__ */", assets.style],
    // the highlighter rides along only when the page has a language for it,
    // so a plain .txt stays small
    [
      "/* __SCRIPT__ */",
      language === null
        ? assets.script
        : `${assets.highlighter}\n${assets.script}`,
    ],
  ]);
  // the map has an entry for every match TOKENS can produce
  return assets.page.replace(TOKENS, (match) => values.get(match)!);
}
