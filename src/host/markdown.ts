import { marked } from "marked";
import { escapeHtml } from "../shared/html";
import { extensionOf } from "./mime";

export function isMarkdown(name: string): boolean {
  return extensionOf(name) === "md";
}

// no script anywhere, and the caller serves this under a sandbox csp
// so any script the markdown carries is neutralized without sanitizing
const STYLE = `
  :root { color-scheme: light dark }
  body { max-width: 44rem; margin: 2rem auto; padding: 0 1rem;
    font: 16px/1.6 system-ui, sans-serif; word-wrap: break-word }
  pre { overflow-x: auto; padding: 1rem; background: #8881; border-radius: 6px }
  code { font-family: ui-monospace, monospace }
  pre code { padding: 0; background: none }
  img { max-width: 100% }
  table { border-collapse: collapse }
  th, td { border: 1px solid #8884; padding: 0.3rem 0.6rem }
  blockquote { margin-inline: 0; padding-left: 1rem;
    border-left: 3px solid #8884; color: #8889 }
`;

export function renderMarkdown(source: string, name: string): string {
  const html = marked.parse(source, { async: false, gfm: true });
  return (
    "<!doctype html>" +
    `<html><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(name)}</title>` +
    `<style>${STYLE}</style></head>` +
    `<body>${html}</body></html>`
  );
}
