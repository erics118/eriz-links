import { assertInlinable, makeNonce } from "../shared/html";
import { MAX_VIEW_BYTES } from "../shared/limits";
import { liveHead, liveText } from "../store/files";
import { notFound, serveFile } from "./files";
import { LANGUAGES } from "./languages";
import { extensionOf } from "./mime";
import { renderViewerPage, type ViewerAssets } from "./viewer-page";
import PAGE from "./viewer/page.html";
import SCRIPT from "./viewer/app.js";
import STYLE from "./viewer/style.css";
// @highlightjs/cdn-assets 11.11.1, byte-identical to upstream: scripts/verify-vendor.mjs holds the hashes
// outside npm audit, so check github.com/highlightjs/highlight.js/security when bumping
import HLJS from "./viewer/highlight.min.js";
import HLJS_OCAML from "./viewer/highlight-ocaml.min.js";

assertInlinable("viewer/style.css", STYLE, "</style");
assertInlinable("viewer/app.js", SCRIPT, "</script");
// the vendored grammars include xml and markdown, so a future version could
// plausibly grow a literal closing tag where today there is none
assertInlinable("viewer/highlight.min.js", HLJS, "</script");
assertInlinable("viewer/highlight-ocaml.min.js", HLJS_OCAML, "</script");

const ASSETS: ViewerAssets = {
  page: PAGE,
  style: STYLE,
  script: SCRIPT,
  // the common bundle covers every language except ocaml, which ships as a
  // standalone grammar that registers itself onto the global the bundle defines,
  // so the two concatenate in that order
  highlighter: `${HLJS}\n${HLJS_OCAML}`,
};

function languageFor(name: string): string | null {
  const extension = extensionOf(name);
  return extension === null ? null : (LANGUAGES.get(extension) ?? null);
}

// a text file shown line-numbered and highlighted, with copy, raw and download
// the page is ours, not the uploader's, so it runs under a nonce csp, not the sandbox
export async function serveViewer(
  request: Request,
  bucket: R2Bucket,
  key: string,
): Promise<Response> {
  const nonce = makeNonce();
  // a HEAD reads only the metadata, since the runtime drops its body unread
  if (request.method === "HEAD") {
    const head = await liveHead(bucket, key);
    if (head === null) return notFound();
    if (head.size > MAX_VIEW_BYTES) return serveFile(request, bucket, key);
    return new Response(null, { headers: viewerHeaders(nonce) });
  }
  const read = await liveText(bucket, key, MAX_VIEW_BYTES);
  if (read === "missing") return notFound();
  // an oversized file streams raw rather than being buffered
  if (read === "too large") return serveFile(request, bucket, key);
  const html = renderViewerPage(
    ASSETS,
    nonce,
    key,
    read.text,
    languageFor(key),
  );
  return new Response(html, { headers: viewerHeaders(nonce) });
}

function viewerHeaders(nonce: string): HeadersInit {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    vary: "accept",
    "content-security-policy":
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
      "form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
}
