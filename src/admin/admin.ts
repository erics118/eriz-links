import { authenticate } from "../auth/auth";
import { assertInlinable, makeNonce } from "../shared/html";
import SCRIPT from "./app.js";
import PAGE from "./page.html";
import STYLE from "./style.css";

// one self-contained page: no external css, js, fonts or images
// nothing user-controlled is interpolated into the html
// api values are written with textContent / setAttribute, never innerHTML

assertInlinable("admin/style.css", STYLE, "</style");
assertInlinable("admin/app.js", SCRIPT, "</script");

// the nonce is spliced before the assets, so a literal __NONCE__ inside a
// bundled asset is not rewritten. replacer functions, not literal strings: a
// `$&` in the injected text would otherwise act as a substitution pattern.
function render(nonce: string): string {
  return PAGE.replaceAll("__NONCE__", () => nonce)
    .replace("/* __STYLE__ */", () => STYLE)
    .replace("/* __SCRIPT__ */", () => SCRIPT);
}

// plain text, not json: this route is reached by browser navigation
// firefox renders json in its viewer, whose document is not this origin
// that would block setting CF_Authorization from the console under wrangler dev
function denied(status = 403): Response {
  return new Response(
    status === 503 ? "authentication unavailable\n" : "forbidden\n",
    {
      status,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

export async function handleAdmin(
  request: Request,
  env: Cloudflare.Env,
): Promise<Response> {
  const authentication = await authenticate(request, env);
  if (authentication.kind === "invalid") return denied();
  if (authentication.kind === "unavailable") return denied(503);

  const nonce = makeNonce();

  return new Response(render(nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy":
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
        "connect-src 'self'; img-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}
