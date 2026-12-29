import { afterEach, describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  call,
  CliError,
  failure,
  loadConfig,
  parseCredentials,
  type Config,
  type Fetch,
} from "../../cli/client.ts";

const homes: string[] = [];

function emptyHome(): string {
  const home = mkdtempSync(join(tmpdir(), "eriz-test-"));
  homes.push(home);
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("parseCredentials", () => {
  it("reads the KEY=value lines the sops template writes", () => {
    expect(
      parseCredentials(
        "# comment\nCF_ACCESS_CLIENT_ID='id.access'\nexport CF_ACCESS_CLIENT_SECRET=\"s3cret\"\n\nOTHER=plain\n",
      ),
    ).toEqual({
      CF_ACCESS_CLIENT_ID: "id.access",
      CF_ACCESS_CLIENT_SECRET: "s3cret",
      OTHER: "plain",
    });
  });
});

describe("loadConfig", () => {
  function configHome(text: string): string {
    const home = emptyHome();
    mkdirSync(join(home, "eriz"));
    writeFileSync(join(home, "eriz", "credentials"), text);
    return home;
  }

  const TOKEN = "CF_ACCESS_CLIENT_ID='id'\nCF_ACCESS_CLIENT_SECRET='secret'\n";

  it("reads the token from the credentials file", () => {
    const home = configHome(TOKEN);
    expect(loadConfig({ XDG_CONFIG_HOME: home })).toEqual({
      base: "https://eriz.cc",
      headers: {
        "cf-access-client-id": "id",
        "cf-access-client-secret": "secret",
      },
      credential: "the service token",
    });
  });

  it("lets the environment win over the file", () => {
    const home = configHome(TOKEN);
    const config = loadConfig({
      XDG_CONFIG_HOME: home,
      CF_ACCESS_CLIENT_ID: "env-id",
      ERIZ_BASE: "https://eriz.cc/",
    });
    expect(config.base).toBe("https://eriz.cc");
    expect(config.headers["cf-access-client-id"]).toBe("env-id");
  });

  // the token opens production, so it never goes to a base that could log it
  it("sends the service token to no base but https://eriz.cc", () => {
    const home = configHome(TOKEN);
    for (const base of ["http://localhost:8787", "http://eriz.cc"]) {
      expect(() =>
        loadConfig({ XDG_CONFIG_HOME: home, ERIZ_BASE: base }),
      ).toThrow(
        `ERIZ_BASE is ${base}: the service token goes only to https://eriz.cc, so set ERIZ_ACCESS_JWT for any other base (see Local development in README.md)`,
      );
    }
  });

  it("sends a raw access jwt instead, to any base", () => {
    expect(
      loadConfig({
        ERIZ_ACCESS_JWT: "jwt",
        ERIZ_BASE: "http://localhost:8787/",
      }),
    ).toEqual({
      base: "http://localhost:8787",
      headers: { "cf-access-jwt-assertion": "jwt" },
      credential: "ERIZ_ACCESS_JWT",
    });
  });

  it("refuses a base that is not a url", () => {
    expect(() =>
      loadConfig({ ERIZ_ACCESS_JWT: "jwt", ERIZ_BASE: "localhost:8787" }),
    ).toThrow("ERIZ_BASE is not an http or https url: localhost:8787");
  });

  it("names the file when credentials are missing", () => {
    const home = emptyHome();
    expect(() => loadConfig({ XDG_CONFIG_HOME: home })).toThrow(
      `missing access credentials: set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET or write ${join(home, "eriz", "credentials")} (see credentials.example)`,
    );
  });

  it("reports a credentials file it cannot read", () => {
    const home = emptyHome();
    const path = join(home, "eriz", "credentials");
    mkdirSync(path, { recursive: true });
    expect(() => loadConfig({ XDG_CONFIG_HOME: home })).toThrow(
      new RegExp(`^could not read ${path}: EISDIR`),
    );
  });
});

describe("call", () => {
  const config: Config = {
    base: "https://eriz.test",
    headers: { "x-token": "t" },
    credential: "the service token",
  };

  function answering(response: Response): {
    fetcher: Fetch;
    seen: RequestInit[];
  } {
    const seen: RequestInit[] = [];
    const fetcher: Fetch = async (_input, init) => {
      seen.push(init ?? {});
      return response;
    };
    return { fetcher, seen };
  }

  const redirect = (location: string) =>
    new Response(null, { status: 302, headers: { location } });

  it("sends json with its content type and the auth headers, never following a redirect", async () => {
    const { fetcher, seen } = answering(Response.json({ ok: true }));
    await call(config, fetcher, "POST", "/api/links", { json: { url: "u" } });
    const headers = new Headers(seen[0]!.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-token")).toBe("t");
    expect(seen[0]!.body).toBe('{"url":"u"}');
    expect(seen[0]!.redirect).toBe("manual");
  });

  it("turns the api's error into the message", async () => {
    const { fetcher } = answering(
      Response.json({ error: "slug 'x' already exists" }, { status: 409 }),
    );
    await expect(
      call(config, fetcher, "POST", "/api/links"),
    ).rejects.toMatchObject({
      message: "slug 'x' already exists",
      exitCode: 1,
      status: 409,
    });
  });

  it("falls back to the status for a body that is not json", async () => {
    const { fetcher } = answering(new Response("oops", { status: 502 }));
    await expect(call(config, fetcher, "GET", "/api/list")).rejects.toThrow(
      "request failed: 502",
    );
  });

  const LOGIN =
    "https://team.cloudflareaccess.com/cdn-cgi/access/login/eriz.cc?kid=k";

  it("names the rejected credential on an access redirect", async () => {
    await expect(
      call(config, answering(redirect(LOGIN)).fetcher, "GET", "/api/list"),
    ).rejects.toThrow(
      "cloudflare access rejected the service token: the access app needs a Service Auth policy that includes it",
    );
    const jwt: Config = { ...config, credential: "ERIZ_ACCESS_JWT" };
    await expect(
      call(jwt, answering(redirect(LOGIN)).fetcher, "GET", "/api/list"),
    ).rejects.toThrow(
      "cloudflare access rejected ERIZ_ACCESS_JWT: it may have expired",
    );
  });

  it("names any other redirect's target", async () => {
    const { fetcher } = answering(redirect("https://www.eriz.test/api/list"));
    await expect(call(config, fetcher, "GET", "/api/list")).rejects.toThrow(
      "https://eriz.test redirected to https://www.eriz.test/api/list: check ERIZ_BASE",
    );
  });

  it("explains a server it cannot reach", async () => {
    const fetcher: Fetch = async () => {
      throw new TypeError("fetch failed", {
        cause: new Error("connect ECONNREFUSED 127.0.0.1:8787"),
      });
    };
    await expect(call(config, fetcher, "GET", "/api/list")).rejects.toThrow(
      new CliError(
        "could not reach https://eriz.test: connect ECONNREFUSED 127.0.0.1:8787",
      ),
    );
  });

  it("sends extra headers and passes the abort signal", async () => {
    const { fetcher, seen } = answering(Response.json({}));
    const signal = new AbortController().signal;
    await call(config, fetcher, "PUT", "/api/files/a", {
      body: "x",
      headers: { "if-match": '"e1"' },
      signal,
    });
    const headers = new Headers(seen[0]!.headers);
    expect(headers.get("if-match")).toBe('"e1"');
    expect(headers.get("x-token")).toBe("t");
    expect(seen[0]!.signal).toBe(signal);
  });
});

describe("failure", () => {
  it("keeps a CliError as it is", () => {
    const error = new CliError("usage", 2);
    expect(failure(error)).toBe(error);
  });

  it("reports any other error by its message alone, with exit 1", () => {
    expect(
      failure(new Error("ENOENT: no such file or directory, open '/x/out'")),
    ).toMatchObject({
      message: "ENOENT: no such file or directory, open '/x/out'",
      exitCode: 1,
    });
    expect(failure("odd")).toMatchObject({ message: "odd", exitCode: 1 });
  });

  it("reports an abort as an interrupt, with exit 130", () => {
    const abort = new DOMException("This operation was aborted", "AbortError");
    expect(failure(abort)).toMatchObject({
      message: "interrupted",
      exitCode: 130,
    });
  });
});
