import type { ListResponse } from "../../src/shared/api-types.ts";
import type { Io } from "../../cli/commands.ts";

export type Call = {
  method: string;
  path: string;
  body: string | null;
  ifMatch?: string;
};

// newest first, as the api sends it
export const LIST: ListResponse = {
  email: "dev@localhost",
  links: [
    {
      slug: "demo",
      url: "https://example.com/",
      short: "https://eriz.test/demo",
      created: "2026-12-01T10:00:00.000Z",
      expires: null,
    },
  ],
  files: [
    {
      name: "index-Q2w3E4.html",
      url: "https://f.eriz.test/index-Q2w3E4.html",
      size: 10,
      created: "2026-12-03T10:00:00.000Z",
      expires: null,
    },
    {
      name: "index-Kk2mN3.css",
      url: "https://f.eriz.test/index-Kk2mN3.css",
      size: 10,
      created: "2026-12-03T09:00:00.000Z",
      expires: null,
    },
    {
      name: "a-Ab3xYz.txt",
      url: "https://f.eriz.test/a-Ab3xYz.txt",
      size: 1500,
      created: "2026-12-02T10:00:00.000Z",
      expires: "2027-01-01T00:00:00.000Z",
    },
  ],
  maxUploadBytes: 100 * 1000 * 1000,
  partBytes: 50 * 1000 * 1000,
  maxViewBytes: 512 * 1024,
};

// an io whose fetch serves LIST for the listing, answers the rest from `answer`,
// and records every request, a blob body as its size
// an aborted signal fails the request the way fetch does
export function fakeIo(
  answer: (call: Call) => unknown = () => ({}),
  overrides: Partial<Io> = {},
) {
  const calls: Call[] = [];
  let output = "";
  let errors = "";
  let interrupt: (() => void) | null = null;
  const io: Io = {
    env: { ERIZ_BASE: "https://eriz.test", ERIZ_ACCESS_JWT: "jwt" },
    out: async (chunk) => {
      output +=
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    },
    err: (text) => {
      errors += text;
    },
    stdin: async () => new TextEncoder().encode("from stdin\n"),
    edit: () => {
      throw new Error("no editor in tests");
    },
    trap: (onInterrupt) => {
      interrupt = onInterrupt;
      return () => {
        interrupt = null;
      };
    },
    fetch: async (input, init = {}) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const { body } = init;
      const ifMatch = new Headers(init.headers).get("if-match");
      const call: Call = {
        method: init.method ?? "GET",
        path: url.pathname + url.search,
        body:
          body === undefined || body === null
            ? null
            : typeof body === "string"
              ? body
              : body instanceof Blob
                ? `<${body.size} bytes>`
                : "<stream>",
        ...(ifMatch === null ? {} : { ifMatch }),
      };
      calls.push(call);
      if (init.signal?.aborted) {
        throw new DOMException("This operation was aborted", "AbortError");
      }
      if (call.method === "GET" && call.path === "/api/list") {
        return Response.json(LIST);
      }
      const result = answer(call);
      return result instanceof Response ? result : Response.json(result ?? {});
    },
    ...overrides,
  };
  return {
    io,
    calls,
    output: () => output,
    errors: () => errors,
    // what ctrl-c does while a command has it trapped
    interrupt: () => interrupt?.(),
  };
}

// the requests a command made, leaving out the listing it read
export function sent(calls: Call[]): string[] {
  return calls
    .filter((c) => !(c.method === "GET" && c.path === "/api/list"))
    .map((c) => `${c.method} ${c.path}`);
}
