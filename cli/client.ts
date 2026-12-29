import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ErrorResponse } from "../src/shared/api-types.ts";

// a failure to report: the message goes to stderr and the code becomes the exit status
// status is the api's http status, when the api gave one
export class CliError extends Error {
  exitCode: number;
  status: number | undefined;

  constructor(message: string, exitCode = 1, status?: number) {
    super(message);
    this.exitCode = exitCode;
    this.status = status;
  }
}

// a wrong command, option or argument, as opposed to a failed request
export const USAGE_ERROR = 2;

// the shell's status for a command stopped by ctrl-c
export const INTERRUPTED = 130;

// any error as the CliError to report, so a crash prints one line, not a stack
export function failure(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof Error && error.name === "AbortError") {
    return new CliError("interrupted", INTERRUPTED);
  }
  return new CliError(error instanceof Error ? error.message : String(error));
}

// credential names what the headers carry, for an error that rejects it
export type Config = {
  base: string;
  headers: Record<string, string>;
  credential: string;
};
export type Fetch = typeof fetch;

const PRODUCTION = "https://eriz.cc";

// ERIZ_BASE without its trailing slash, or production
export function baseOf(env: NodeJS.ProcessEnv): string {
  const raw = env.ERIZ_BASE ?? PRODUCTION;
  const base = raw.replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base) || !URL.canParse(base)) {
    throw new CliError(`ERIZ_BASE is not an http or https url: ${raw}`);
  }
  return base;
}

// the shell-style KEY=value lines the nixos sops template writes
export function parseCredentials(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    const value = match[2]!.trim();
    values[match[1]!] = /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value;
  }
  return values;
}

// the environment wins over the credentials file
// ERIZ_ACCESS_JWT stands in for access itself, for a local wrangler dev
// the service token opens production, so no other base ever receives it
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const base = baseOf(env);
  if (env.ERIZ_ACCESS_JWT) {
    return {
      base,
      headers: { "cf-access-jwt-assertion": env.ERIZ_ACCESS_JWT },
      credential: "ERIZ_ACCESS_JWT",
    };
  }
  if (base !== PRODUCTION) {
    throw new CliError(
      `ERIZ_BASE is ${base}: the service token goes only to ${PRODUCTION}, so set ERIZ_ACCESS_JWT for any other base (see Local development in README.md)`,
    );
  }

  const dir = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  const path = join(dir, "eriz", "credentials");
  let file: Record<string, string> = {};
  try {
    file = parseCredentials(readFileSync(path, "utf8"));
  } catch (error) {
    // no file is fine: the environment may still carry both values
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CliError(`could not read ${path}: ${failure(error).message}`);
    }
  }
  const id = env.CF_ACCESS_CLIENT_ID ?? file.CF_ACCESS_CLIENT_ID;
  const secret = env.CF_ACCESS_CLIENT_SECRET ?? file.CF_ACCESS_CLIENT_SECRET;
  if (!id || !secret) {
    throw new CliError(
      `missing access credentials: set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET or write ${path} (see credentials.example)`,
    );
  }
  return {
    base,
    headers: { "cf-access-client-id": id, "cf-access-client-secret": secret },
    credential: "the service token",
  };
}

export type CallInit = {
  body?: NonNullable<RequestInit["body"]>;
  json?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

// what a redirect means: access sends a rejected credential to its login page
function redirected(config: Config, response: Response): CliError {
  const location = response.headers.get("location") ?? "";
  if (!location.includes("/cdn-cgi/access/")) {
    return new CliError(
      `${config.base} redirected to ${location}: check ERIZ_BASE`,
    );
  }
  const hint =
    config.credential === "ERIZ_ACCESS_JWT"
      ? "it may have expired"
      : "the access app needs a Service Auth policy that includes it";
  return new CliError(
    `cloudflare access rejected ${config.credential}: ${hint}`,
  );
}

// every api request: auth headers on, redirects off, a non-2xx turned into its error
export async function call(
  config: Config,
  fetcher: Fetch,
  method: string,
  path: string,
  init: CallInit = {},
): Promise<Response> {
  const headers = new Headers({ ...init.headers, ...config.headers });
  let body = init.body;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  }
  let response: Response;
  try {
    response = await fetcher(`${config.base}${path}`, {
      method,
      headers,
      redirect: "manual",
      ...(body === undefined ? {} : { body }),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    // node's fetch says only "fetch failed" and keeps the reason in its cause
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    throw new CliError(
      `could not reach ${config.base}: ${failure(cause).message}`,
    );
  }

  if (response.status >= 300 && response.status < 400) {
    throw redirected(config, response);
  }
  if (!response.ok) {
    let error: string | null = null;
    try {
      error = ((await response.json()) as ErrorResponse).error ?? null;
    } catch {
      // not json, so the status is all there is
    }
    throw new CliError(
      error ?? `request failed: ${response.status}`,
      1,
      response.status,
    );
  }
  return response;
}
