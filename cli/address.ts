import { MIN_TTL_SECONDS } from "../src/shared/limits.ts";
import { CliError, USAGE_ERROR } from "./client.ts";

export type Kind = "link" | "file";

function invalid(kind: Kind, text: string): CliError {
  return new CliError(`not a valid ${kind}: ${text}`, USAGE_ERROR);
}

// a full url, or one without its scheme such as eriz.cc/x
// neither a slug nor a file name holds a '/', so a dotted word before one is a host
function asUrl(kind: Kind, text: string): URL | null {
  try {
    if (/^https?:\/\//.test(text)) return new URL(text);
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?\//i.test(text)) {
      return new URL(`https://${text}`);
    }
  } catch {
    throw invalid(kind, text);
  }
  return null;
}

// the hosts a record's url is on: the base's and eriz.cc's, files under f.
function hostsOf(base: string): Record<Kind, string[]> {
  const host = new URL(base).host;
  const hosts = [...new Set([host, "eriz.cc"])];
  return { link: hosts, file: hosts.map((h) => `f.${h}`) };
}

// a link's slug or a file's name, given bare or as the record's url
// a url on any other host is refused, so a swapped argument cannot name a record
export function parseName(kind: Kind, text: string, base: string): string {
  const url = asUrl(kind, text);
  if (url === null) {
    if (!text) throw invalid(kind, text);
    return text;
  }
  const hosts = hostsOf(base);
  const urlKind = (["link", "file"] as const).find((k) =>
    hosts[k].includes(url.host),
  );
  if (urlKind === undefined) {
    throw new CliError(
      `${text} is not a ${kind} url: those are on ${hosts[kind].join(" or ")}`,
      USAGE_ERROR,
    );
  }
  if (urlKind !== kind) {
    throw new CliError(
      `${text} is a ${urlKind} url, not a ${kind}`,
      USAGE_ERROR,
    );
  }
  let path: string;
  try {
    path = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw invalid(kind, text);
  }
  const name = kind === "link" ? path.replace(/\/+$/, "") : path;
  if (!name) throw invalid(kind, text);
  return name;
}

const UNITS: Record<string, number> = { m: 60, h: 3600, d: 86400, w: 604800 };

// 30m, 12h, 7d or 2w as seconds
export function parseDuration(text: string): number {
  const match = /^(\d+)([mhdw])$/.exec(text);
  if (!match) {
    throw new CliError(
      `--expire takes a number and a unit (m, h, d or w), like 7d: got '${text}'`,
      USAGE_ERROR,
    );
  }
  const seconds = Number(match[1]) * UNITS[match[2]!]!;
  if (seconds < MIN_TTL_SECONDS) {
    throw new CliError(
      `--expire must be at least ${MIN_TTL_SECONDS / 60}m`,
      USAGE_ERROR,
    );
  }
  return seconds;
}

// a duration, or never to clear the expiry a replace would keep
export function parseExpiry(text: string): number | null {
  return text === "never" ? null : parseDuration(text);
}
