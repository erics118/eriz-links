import { createWriteStream, openAsBlob } from "node:fs";
import {
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";
import type {
  CreateLinkRequest,
  EditLinkRequest,
  FileResponse,
  LinkResponse,
  ListResponse,
  StartUploadResponse,
  UploadedPart,
} from "../src/shared/api-types.ts";
import { MAX_UPLOAD_BYTES, PART_BYTES } from "../src/shared/limits.ts";
import { randomSlug } from "../src/shared/random.ts";
import { parseDuration, parseExpiry, parseName, type Kind } from "./address.ts";
import {
  baseOf,
  call,
  CliError,
  failure,
  loadConfig,
  USAGE_ERROR,
  type CallInit,
  type Fetch,
} from "./client.ts";

// everything a command touches outside itself, so a test can stand in for each
export type Io = {
  fetch: Fetch;
  env: NodeJS.ProcessEnv;
  // resolves once stdout can take more, so a big file never piles up in memory
  out: (chunk: string | Uint8Array) => Promise<void>;
  err: (text: string) => void;
  stdin: () => Promise<Uint8Array>;
  edit: (path: string) => void;
  // ctrl-c runs onInterrupt instead of exiting, until the returned function is called
  trap: (onInterrupt: () => void) => () => void;
};

type Values = Record<string, string | boolean | undefined>;
type Options = NonNullable<ParseArgsConfig["options"]>;

type Spec = {
  usage: string;
  // one clause, for the lists of commands
  summary: string;
  // more lines, for the command's own help
  about?: string[];
  options: Options;
  positionals: [number, number];
  run: (io: Io, args: string[], values: Values) => Promise<void>;
  // what --json prints, or false for a command whose stdout carries a file's bytes
  json: string | false;
  // the values --expire takes, for a command that has it
  durations?: string;
};

// one command's link to the api, made only once a command needs it
// so help and usage errors work without credentials
function session(io: Io) {
  const config = loadConfig(io.env);
  const request = (method: string, path: string, init?: CallInit) =>
    call(config, io.fetch, method, path, init);
  const json = async <T>(
    method: string,
    path: string,
    init?: CallInit,
  ): Promise<T> => (await request(method, path, init)).json() as Promise<T>;
  let list: Promise<ListResponse> | null = null;
  return {
    request,
    json,
    // r2 lists are consistent, so one read serves the whole command
    listing: () => (list ??= json<ListResponse>("GET", "/api/list")),
  };
}

type Session = ReturnType<typeof session>;

// the url a person reads, or the whole response for a script
async function print(
  io: Io,
  values: Values,
  human: string,
  data: unknown,
): Promise<void> {
  await io.out(`${values.json ? JSON.stringify(data) : human}\n`);
}

const filePath = (name: string) => `/api/files/${encodeURIComponent(name)}`;
const linkPath = (slug: string) => `/api/links/${encodeURIComponent(slug)}`;

// a record named on the command line, its url checked against the base's hosts
const nameOf = (io: Io, kind: Kind, text: string) =>
  parseName(kind, text, baseOf(io.env));

const expireOf = (values: Values): number | undefined =>
  typeof values.expire === "string" ? parseDuration(values.expire) : undefined;

// on a replace, absent keeps the old expiry and null clears it
const replaceExpireOf = (values: Values): number | null | undefined =>
  typeof values.expire === "string" ? parseExpiry(values.expire) : undefined;

// ttl=none is how the api's query clears an expiry
const ttlText = (ttl: number | null) => (ttl === null ? "none" : String(ttl));

type UploadOptions = {
  exact: boolean;
  ttl?: number | null | undefined;
  replace?: boolean;
  // the etag the bytes were read at, so a replace over a newer write fails
  ifMatch?: string | null;
};

function uploadQuery(name: string, options: UploadOptions): string {
  const query = new URLSearchParams({ name });
  if (options.exact) query.set("exact", "1");
  if (options.replace) query.set("replace", "1");
  if (options.ttl !== undefined) query.set("ttl", ttlText(options.ttl));
  return query.toString();
}

const changedError = (name: string) =>
  new CliError(`'${name}' changed since it was read`);

// one file, in one request or, over the cap, in parts
async function uploadBlob(
  io: Io,
  s: Session,
  name: string,
  blob: Blob,
  options: UploadOptions,
): Promise<FileResponse> {
  if (blob.size <= MAX_UPLOAD_BYTES) {
    if (options.replace) {
      const query =
        options.ttl === undefined ? "" : `?ttl=${ttlText(options.ttl)}`;
      return s.json<FileResponse>("PUT", `${filePath(name)}${query}`, {
        body: blob,
        ...(options.ifMatch
          ? { headers: { "if-match": options.ifMatch } }
          : {}),
      });
    }
    return s.json<FileResponse>(
      "POST",
      `/api/files?${uploadQuery(name, options)}`,
      { body: blob },
    );
  }

  const started = await s.json<StartUploadResponse>(
    "POST",
    `/api/uploads?${uploadQuery(name, options)}`,
  );
  const base = `/api/uploads/${encodeURIComponent(started.uploadId)}`;
  const key = new URLSearchParams({ name: started.name }).toString();
  // complete takes back the replaced file's etag, so a write in between aborts it
  const complete = started.etag
    ? `${key}&${new URLSearchParams({ etag: started.etag }).toString()}`
    : key;
  const stop = new AbortController();
  const release = io.trap(() => stop.abort());
  try {
    if (options.ifMatch && started.etag !== options.ifMatch) {
      throw changedError(name);
    }
    const parts: UploadedPart[] = [];
    for (let at = 0; at < blob.size; at += PART_BYTES) {
      parts.push(
        await s.json<UploadedPart>(
          "PUT",
          `${base}/${parts.length + 1}?${key}`,
          { body: blob.slice(at, at + PART_BYTES), signal: stop.signal },
        ),
      );
    }
    return await s.json<FileResponse>("POST", `${base}/complete?${complete}`, {
      json: { parts },
      signal: stop.signal,
    });
  } catch (error) {
    // an unfinished upload holds its parts in r2 until it is aborted
    // a 404 means the api already ended it
    await s.request("DELETE", `${base}?${key}`).catch((abortError: unknown) => {
      const reported = failure(abortError);
      if (reported.status === 404) return;
      io.err(
        `warning: could not abort the unfinished upload: ${reported.message}\n`,
      );
    });
    throw error;
  } finally {
    release();
  }
}

// a path's bytes, or stdin's for '-'
async function source(io: Io, path: string): Promise<Blob> {
  if (path === "-") return new Blob([new Uint8Array(await io.stdin())]);
  let directory: boolean;
  try {
    directory = (await stat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new CliError(`no such file: ${path}`, USAGE_ERROR);
  }
  if (directory) {
    throw new CliError(`can't upload a directory: ${path}`, USAGE_ERROR);
  }
  return openAsBlob(path);
}

// a missing file named before a replace, which would otherwise upload first
// links are not looked up: kv lists lag a fresh write, so a link's own 404 is the check
async function findFile(s: Session, name: string): Promise<void> {
  const { files } = await s.listing();
  if (!files.some((f) => f.name === name)) {
    throw new CliError(`no such file: ${name}`);
  }
}

// each record in turn, so a failure leaves the earlier ones removed and reported
async function remove(
  io: Io,
  values: Values,
  names: string[],
  pathOf: (name: string) => string,
) {
  const s = session(io);
  const removed: string[] = [];
  try {
    for (const name of names) {
      await s.request("DELETE", pathOf(name));
      removed.push(name);
      if (!values.json) await io.out(`removed ${name}\n`);
    }
  } finally {
    if (values.json) await io.out(`${JSON.stringify({ removed })}\n`);
  }
}

async function linkAdd(io: Io, [url]: string[], values: Values) {
  const body: CreateLinkRequest = { url: url! };
  if (typeof values.slug === "string") body.slug = values.slug;
  const ttl = expireOf(values);
  if (ttl !== undefined) body.ttl = ttl;
  const created = await session(io).json<LinkResponse>("POST", "/api/links", {
    json: body,
  });
  await print(io, values, created.short, created);
}

async function linkPut(io: Io, [url, target]: string[], values: Values) {
  const slug = nameOf(io, "link", target!);
  const body: EditLinkRequest = { url: url! };
  const ttl = replaceExpireOf(values);
  if (ttl !== undefined) body.ttl = ttl;
  const edited = await session(io).json<LinkResponse>("PATCH", linkPath(slug), {
    json: body,
  });
  await print(io, values, `${edited.short}${until(edited.expires)}`, edited);
}

async function linkMv(io: Io, [from, to]: string[], values: Values) {
  const slug = nameOf(io, "link", from!);
  const moved = await session(io).json<LinkResponse>("PATCH", linkPath(slug), {
    json: { slug: nameOf(io, "link", to!) },
  });
  await print(io, values, moved.short, moved);
}

async function linkRm(io: Io, targets: string[], values: Values) {
  const slugs = targets.map((target) => nameOf(io, "link", target));
  await remove(io, values, slugs, linkPath);
}

async function linkLs(io: Io, [prefix]: string[], values: Values) {
  const start = prefix === undefined ? "" : nameOf(io, "link", prefix);
  const { links } = await session(io).listing();
  await printList(
    io,
    values,
    links.filter((link) => link.slug.startsWith(start)),
    (link) =>
      `${stamp(link.created)}  ${link.short}  -> ${link.url}${until(link.expires)}`,
  );
}

async function fileAdd(io: Io, [path]: string[], values: Values) {
  const ttl = expireOf(values);
  const blob = await source(io, path!);
  const fallback = path === "-" ? "paste.txt" : basename(path!);
  const name = typeof values.name === "string" ? values.name : fallback;
  const created = await uploadBlob(io, session(io), name, blob, {
    exact: values.exact === true,
    ttl,
  });
  await print(io, values, created.url, created);
}

async function filePut(io: Io, [path, target]: string[], values: Values) {
  const name = nameOf(io, "file", target!);
  const ttl = replaceExpireOf(values);
  const blob = await source(io, path!);
  const s = session(io);
  await findFile(s, name);
  const replaced = await uploadBlob(io, s, name, blob, {
    exact: true,
    replace: true,
    ttl,
  });
  await print(
    io,
    values,
    `${replaced.url}${until(replaced.expires)}`,
    replaced,
  );
}

// streamed, so a big file never sits whole in memory
async function fileGet(io: Io, [target]: string[], values: Values) {
  const name = nameOf(io, "file", target!);
  const response = await session(io).request("GET", filePath(name));
  // node's fetch types leave a body's chunks untyped
  const body = (response.body ?? []) as AsyncIterable<Uint8Array>;
  if (typeof values.output === "string") return saveTo(values.output, body);
  for await (const chunk of body) await io.out(chunk);
}

// renamed over path only once whole, so a failed download leaves what was there
async function saveTo(path: string, body: AsyncIterable<Uint8Array>) {
  const temp = join(dirname(path), `.${basename(path)}.${randomSlug()}.part`);
  try {
    await pipeline(body, createWriteStream(temp, { flags: "wx" }));
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function fileEdit(io: Io, [target]: string[], values: Values) {
  const name = nameOf(io, "file", target!);
  const s = session(io);
  const response = await s.request("GET", filePath(name));
  const etag = response.headers.get("etag");
  const bytes = Buffer.from(await response.arrayBuffer());
  const dir = await mkdtemp(join(tmpdir(), "eriz-"));
  // the real name, so the editor picks its mode from the extension
  const path = join(dir, name);
  await writeFile(path, bytes);
  try {
    io.edit(path);
    const after = await readFile(path);
    if (after.equals(bytes)) {
      await print(io, values, "unchanged", { name, changed: false });
    } else {
      const replaced = await uploadBlob(
        io,
        s,
        name,
        new Blob([new Uint8Array(after)]),
        { exact: true, replace: true, ifMatch: etag },
      );
      await print(io, values, `${replaced.url}${until(replaced.expires)}`, {
        ...replaced,
        changed: true,
      });
    }
  } catch (error) {
    // the copy stays on disk, so a failed save loses no edit
    const reported = failure(error);
    throw new CliError(
      `${reported.message}; the edit is kept at ${path}`,
      reported.exitCode,
    );
  }
  await rm(dir, { recursive: true, force: true });
}

async function fileMv(io: Io, [from, to]: string[], values: Values) {
  const name = nameOf(io, "file", from!);
  const moved = await session(io).json<FileResponse>("PATCH", filePath(name), {
    json: { name: nameOf(io, "file", to!), exact: values.exact === true },
  });
  await print(io, values, moved.url, moved);
}

async function fileRm(io: Io, targets: string[], values: Values) {
  const names = targets.map((target) => nameOf(io, "file", target));
  await remove(io, values, names, filePath);
}

async function fileLs(io: Io, [prefix]: string[], values: Values) {
  const start = prefix === undefined ? "" : nameOf(io, "file", prefix);
  const { files } = await session(io).listing();
  await printList(
    io,
    values,
    files.filter((file) => file.name.startsWith(start)),
    (file) =>
      `${stamp(file.created)}  ${file.url}  ${size(file.size)}${until(file.expires)}`,
  );
}

// local time to the minute, as the admin page shows it, blank when unknown
function stamp(iso: string | null): string {
  if (iso === null) return " ".repeat(16);
  const at = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function until(expires: string | null): string {
  return expires === null ? "" : `  (expires ${stamp(expires)})`;
}

// decimal units, matching the upload cap
function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1000 ** 2) return `${Math.round(bytes / 1000)} KB`;
  if (bytes < 1000 ** 3) return `${Math.round(bytes / 1000 ** 2)} MB`;
  return `${Math.round(bytes / 1000 ** 3)} GB`;
}

// one line per record, newest first as the api sends them
async function printList<T>(
  io: Io,
  values: Values,
  records: T[],
  line: (record: T) => string,
): Promise<void> {
  if (values.json) await io.out(`${JSON.stringify(records)}\n`);
  else if (!records.length) await io.out("(empty)\n");
  else await io.out(records.map((record) => `${line(record)}\n`).join(""));
}

const COMMON: Options = { help: { type: "boolean", short: "h" } };
const JSON_OPTION: Options = { json: { type: "boolean" } };

type Noun = {
  name: Kind;
  alias: string;
  // how a record of this kind is named on the command line
  naming: string;
  verbs: Map<string, Spec>;
};

const DURATIONS = "durations: 30m, 12h, 7d, 2w";
const REPLACE_DURATIONS = `${DURATIONS}, or never to clear the expiry`;
const KEPT = "the expiry is kept unless --expire sets or clears it";
const PERMANENT = "there is no undo and no backup";

const LINK_JSON = "{slug, url, short, expires}";
const FILE_JSON = "{name, url, expires}";

const LINK: Noun = {
  name: "link",
  alias: "l",
  naming: "a link is its slug or its short url",
  verbs: new Map<string, Spec>([
    [
      "add",
      {
        usage:
          "eriz link add <url> [--slug <slug>] [--expire <duration>] [--json]",
        summary: "shorten a url",
        options: { slug: { type: "string" }, expire: { type: "string" } },
        positionals: [1, 1],
        run: linkAdd,
        json: LINK_JSON,
        durations: DURATIONS,
      },
    ],
    [
      "put",
      {
        usage:
          "eriz link put <url> <link> [--expire <duration>|never] [--json]",
        summary: "new url, same short link",
        about: [
          "<url> is the new target and <link> the short link to change",
          KEPT,
        ],
        options: { expire: { type: "string" } },
        positionals: [2, 2],
        run: linkPut,
        json: LINK_JSON,
        durations: REPLACE_DURATIONS,
      },
    ],
    [
      "mv",
      {
        usage: "eriz link mv <link> <new-slug> [--json]",
        summary: "rename a link",
        options: {},
        positionals: [2, 2],
        run: linkMv,
        json: LINK_JSON,
      },
    ],
    [
      "rm",
      {
        usage: "eriz link rm <link>... [--json]",
        summary: "permanently remove links",
        about: [PERMANENT, "it stops at the first failure"],
        options: {},
        positionals: [1, Infinity],
        run: linkRm,
        json: "{removed: [slug, ...]}, also after a failure",
      },
    ],
    [
      "ls",
      {
        usage: "eriz link ls [prefix] [--json]",
        summary: "list links, optionally under a slug prefix",
        options: {},
        positionals: [0, 1],
        run: linkLs,
        json: "[{slug, url, short, created, expires}, ...]",
      },
    ],
  ]),
};

const FILE: Noun = {
  name: "file",
  alias: "f",
  naming: "a file is its name or its url",
  verbs: new Map<string, Spec>([
    [
      "add",
      {
        usage:
          "eriz file add <path|-> [--name <name>] [--exact] [--expire <duration>] [--json]",
        summary: "upload a file or stdin to a public url",
        about: [
          "anyone with the url can read it",
          "the name gets a random token unless --exact",
        ],
        options: {
          name: { type: "string" },
          exact: { type: "boolean" },
          expire: { type: "string" },
        },
        positionals: [1, 1],
        run: fileAdd,
        json: FILE_JSON,
        durations: DURATIONS,
      },
    ],
    [
      "put",
      {
        usage:
          "eriz file put <path|-> <file> [--expire <duration>|never] [--json]",
        summary: "new contents, same url",
        about: [KEPT],
        options: { expire: { type: "string" } },
        positionals: [2, 2],
        run: filePut,
        json: FILE_JSON,
        durations: REPLACE_DURATIONS,
      },
    ],
    [
      "get",
      {
        usage: "eriz file get <file> [-o <path>]",
        summary: "write a file's bytes to stdout or a path",
        options: { output: { type: "string", short: "o" } },
        positionals: [1, 1],
        run: fileGet,
        json: false,
      },
    ],
    [
      "edit",
      {
        usage: "eriz file edit <file> [--json]",
        summary: "edit a file in $VISUAL or $EDITOR, saving it back if changed",
        about: [
          "the save fails if the file changed since it was read",
          "a failed save keeps the edited copy and names its path",
        ],
        options: {},
        positionals: [1, 1],
        run: fileEdit,
        json: "{name, changed}, plus url and expires when it saved",
      },
    ],
    [
      "mv",
      {
        usage: "eriz file mv <file> <new-name> [--exact] [--json]",
        summary: "rename a file",
        about: ["the new name gets a fresh token unless --exact"],
        options: { exact: { type: "boolean" } },
        positionals: [2, 2],
        run: fileMv,
        json: FILE_JSON,
      },
    ],
    [
      "rm",
      {
        usage: "eriz file rm <file>... [--json]",
        summary: "permanently remove files",
        about: [PERMANENT, "it stops at the first failure"],
        options: {},
        positionals: [1, Infinity],
        run: fileRm,
        json: "{removed: [name, ...]}, also after a failure",
      },
    ],
    [
      "ls",
      {
        usage: "eriz file ls [prefix] [--json]",
        summary: "list files, optionally under a name prefix",
        options: {},
        positionals: [0, 1],
        run: fileLs,
        json: "[{name, url, size, created, expires}, ...]",
      },
    ],
  ]),
};

const NOUNS = [LINK, FILE];

// a noun with its alias, then each verb with its summary
function section(noun: Noun): string[] {
  return [
    `${noun.name} (${noun.alias})`,
    ...[...noun.verbs].map(
      ([verb, spec]) => `  ${verb.padEnd(6)}${spec.summary}`,
    ),
  ];
}

export const USAGE = [
  "usage: eriz <link|file> <command> [options]",
  "",
  ...NOUNS.flatMap((noun) => [...section(noun), ""]),
  ...NOUNS.map((noun) => noun.naming),
  "exit status: 0 done, 1 failed, 2 usage error, 130 interrupted",
  "credentials: ~/.config/eriz/credentials, or CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET",
  "another server, such as a local wrangler dev: ERIZ_BASE=<url> ERIZ_ACCESS_JWT=<token>",
  "run eriz <link|file> <command> --help for its options",
].join("\n");

function nounUsage(noun: Noun): string {
  return [
    `usage: eriz ${noun.name} <command> [options]`,
    "",
    ...section(noun),
    "",
    noun.naming,
    `run eriz ${noun.name} <command> --help for its options`,
  ].join("\n");
}

function helpFor(noun: Noun, spec: Spec): string {
  return [
    `usage: ${spec.usage}`,
    "",
    spec.summary,
    ...(spec.about ?? []),
    "",
    ...(spec.json === false ? [] : [`--json prints ${spec.json}`]),
    ...(spec.durations === undefined ? [] : [spec.durations]),
    noun.naming,
  ].join("\n");
}

const HELP = new Set(["help", "--help", "-h"]);

export async function main(io: Io, argv: string[]): Promise<void> {
  // eriz help <noun> [verb] is the same as adding --help
  const args =
    argv[0] === "help" && argv.length > 1 ? [...argv.slice(1), "--help"] : argv;
  const [word, verb, ...rest] = args;
  if (word === undefined || HELP.has(word)) {
    await io.out(`${USAGE}\n`);
    return;
  }
  const noun = NOUNS.find((n) => n.name === word || n.alias === word);
  if (!noun) {
    throw new CliError(`unknown command '${word}'\n\n${USAGE}`, USAGE_ERROR);
  }
  if (verb === undefined || HELP.has(verb)) {
    await io.out(`${nounUsage(noun)}\n`);
    return;
  }
  const spec = noun.verbs.get(verb);
  if (!spec) {
    throw new CliError(
      `unknown ${noun.name} command '${verb}'\n\n${nounUsage(noun)}`,
      USAGE_ERROR,
    );
  }

  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({
      args: rest,
      options: {
        ...COMMON,
        ...(spec.json === false ? {} : JSON_OPTION),
        ...spec.options,
      },
      allowPositionals: true,
      strict: true,
    }) as { values: Values; positionals: string[] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError(`${message}\nusage: ${spec.usage}`, USAGE_ERROR);
  }
  if (parsed.values.help) {
    await io.out(`${helpFor(noun, spec)}\n`);
    return;
  }
  const [min, max] = spec.positionals;
  const count = parsed.positionals.length;
  if (count < min || count > max) {
    throw new CliError(`usage: ${spec.usage}`, USAGE_ERROR);
  }
  await spec.run(io, parsed.positionals, parsed.values);
}
