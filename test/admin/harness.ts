import { vi } from "vitest";
import PAGE from "../../src/admin/page.html?raw";
import SCRIPT from "../../src/admin/app.js?raw";

// the real page markup, so a renamed id fails here rather than in the browser
export const BODY = /<body>([\s\S]*)<\/body>/.exec(PAGE)?.[1] ?? "";

export function emptyList() {
  return {
    email: "dev@localhost",
    links: [],
    files: [],
    maxUploadBytes: 100 * 1000 * 1000,
    partBytes: 50 * 1000 * 1000,
    maxViewBytes: 512 * 1024,
  };
}

export const calls: {
  path: string;
  method: string;
  body?: unknown;
  ifMatch?: string;
}[] = [];

export const settle = () => new Promise((r) => setTimeout(r, 0));

// per-call fields that replace the ok:200 default, so a test can drive an error
type Response = {
  status: number;
  ok: boolean;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
  type: string;
  headers: Headers;
  arrayBuffer: () => Promise<ArrayBuffer>;
};
type Override = (
  path: string,
  init: RequestInit,
) => Partial<Response> | undefined;

// the window listeners the last mount added, since every test reruns app.js
// against the same window
const listeners: [string, EventListenerOrEventListenerObject][] = [];

// loads page.html and runs app.js against it, so /api/list resolves to list
// the url's hash is the given one, so no test inherits another's pill
export async function mountWith(
  list: unknown,
  override?: Override,
  hash = "",
): Promise<void> {
  // a prior test may have left a modal open; escape closes it through that
  // iife's own handler, unbinding its document keydown before the dom is swapped
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  for (const [type, listener] of listeners.splice(0)) {
    window.removeEventListener(type, listener);
  }
  history.replaceState(null, "", `${location.pathname}${hash}`);
  document.body.innerHTML = BODY;
  calls.length = 0;
  globalThis.fetch = vi.fn(async (path: string, init: RequestInit = {}) => {
    const ifMatch = new Headers(init.headers).get("if-match");
    calls.push({
      path,
      method: init.method ?? "GET",
      body: init.body,
      ...(ifMatch === null ? {} : { ifMatch }),
    });
    return {
      status: 200,
      ok: true,
      json: async () => (path === "/api/list" ? list : {}),
      // any text body the page reads
      text: async () => "stored body\n",
      type: "basic",
      headers: new Headers(),
      // a file's body for the edit modal, read as bytes
      arrayBuffer: async () => new TextEncoder().encode("stored body\n").buffer,
      ...override?.(path, init),
    };
  }) as unknown as typeof fetch;

  // app.js is an iife, so evaluating it is how it installs itself
  const add = window.addEventListener;
  window.addEventListener = function (
    this: Window,
    ...args: Parameters<Window["addEventListener"]>
  ) {
    listeners.push([args[0], args[1]]);
    add.apply(this, args);
  } as Window["addEventListener"];
  try {
    new Function(SCRIPT)();
  } finally {
    window.addEventListener = add;
  }
  await settle();
}
