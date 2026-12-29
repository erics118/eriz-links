import { afterEach, describe, it, expect } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { failure } from "../../cli/client.ts";
import { main, USAGE } from "../../cli/commands.ts";
import { MAX_UPLOAD_BYTES } from "../../src/shared/limits.ts";
import { fakeIo, LIST, sent } from "./harness.ts";

// every directory a test made, removed after it
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// a throwaway directory holding these files
function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "eriz-cli-"));
  dirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return dir;
}

// the error main rejected with, as eriz.ts reports it
async function failed(promise: Promise<void>) {
  try {
    await promise;
  } catch (error) {
    return failure(error);
  }
  throw new Error("expected the command to fail");
}

const files = (body: unknown) => () => body;

// what main prints for these arguments, with no credentials and no requests
async function help(argv: string[]): Promise<string> {
  const { io, output, calls } = fakeIo();
  await main({ ...io, env: {} }, argv);
  expect(calls).toEqual([]);
  return output();
}

describe("help and usage", () => {
  it("prints both nouns, their aliases and their commands at the top level", async () => {
    for (const argv of [[], ["help"], ["--help"], ["-h"]]) {
      expect(await help(argv)).toBe(`${USAGE}\n`);
    }
    expect(USAGE).toContain("link (l)\n  add   shorten a url\n  put   new url");
    expect(USAGE).toContain(
      "file (f)\n  add   upload a file or stdin to a public url\n",
    );
    expect(USAGE).toContain("  ls    list files");
    expect(USAGE).toContain("  rm    permanently remove files\n");
  });

  it("names the exit codes, the credentials and the other base at the top level", () => {
    expect(USAGE).toContain(
      "exit status: 0 done, 1 failed, 2 usage error, 130 interrupted",
    );
    expect(USAGE).toContain("~/.config/eriz/credentials");
    expect(USAGE).toContain("ERIZ_BASE");
    expect(USAGE).toContain("ERIZ_ACCESS_JWT");
    // only the commands that take --expire list durations
    expect(USAGE).not.toContain("durations");
  });

  it("gives each command its --json shape and, where it applies, durations", async () => {
    const add = await help(["link", "add", "--help"]);
    expect(add).toContain("--json prints {slug, url, short, expires}");
    expect(add).toContain("durations: 30m, 12h, 7d, 2w\n");
    const put = await help(["file", "put", "--help"]);
    expect(put).toContain("durations: 30m, 12h, 7d, 2w, or never");
    expect(put).toContain("the expiry is kept unless --expire");
    const rm = await help(["link", "rm", "--help"]);
    expect(rm).toContain("there is no undo");
    expect(rm).toContain("--json prints {removed: [slug, ...]}");
    expect(rm).not.toContain("durations");
    const get = await help(["file", "get", "--help"]);
    expect(get).not.toContain("--json");
    expect(await help(["file", "add", "--help"])).toContain(
      "anyone with the url can read it",
    );
    expect(await help(["link", "put", "--help"])).toContain(
      "<url> is the new target and <link> the short link to change",
    );
  });

  it("prints a noun's commands under its name or alias", async () => {
    for (const argv of [
      ["link"],
      ["link", "--help"],
      ["l", "-h"],
      ["help", "link"],
      ["help", "l"],
      ["link", "help"],
    ]) {
      const text = await help(argv);
      expect(text).toMatch(/^usage: eriz link <command>/);
      expect(text).toContain("link (l)\n  add   shorten a url\n");
      expect(text).not.toContain("file (f)");
    }
    const text = await help(["f", "--help"]);
    expect(text).toMatch(/^usage: eriz file <command>/);
    expect(text).toContain("  edit  edit a file in $VISUAL or $EDITOR");
  });

  it("prints a command's usage under --help or help", async () => {
    for (const argv of [
      ["file", "add", "--help"],
      ["f", "add", "-h"],
      ["help", "file", "add"],
    ]) {
      expect(await help(argv)).toMatch(/^usage: eriz file add <path\|->/);
    }
    expect(await help(["l", "put", "--help"])).toMatch(
      /^usage: eriz link put <url> <link>/,
    );
  });

  it("exits 2 on an unknown noun, command, option or argument count", async () => {
    const { io, calls } = fakeIo();
    for (const argv of [
      ["nope"],
      ["toString"],
      ["ls"],
      ["rm", "demo"],
      ["help", "nope"],
      ["link", "nope"],
      ["file", "toString"],
      ["help", "link", "nope"],
      ["link", "add", "--bogus", "u"],
      ["link", "add"],
      ["link", "put", "u"],
      ["file", "get"],
      // its stdout carries the file's bytes
      ["file", "get", "a.txt", "--json"],
      ["link", "add", "u", "--expire", "never"],
    ]) {
      await expect(main(io, argv)).rejects.toMatchObject({ exitCode: 2 });
    }
    expect(calls).toEqual([]);
  });

  it("shows the relevant usage with an unknown noun or command", async () => {
    const { io } = fakeIo();
    await expect(main(io, ["url", "demo"])).rejects.toThrow(
      `unknown command 'url'\n\n${USAGE}`,
    );
    await expect(main(io, ["f", "url"])).rejects.toThrow(
      /^unknown file command 'url'\n\nusage: eriz file <command>/,
    );
  });

  it("names the kind of a url given to the other noun, sending nothing", async () => {
    const { io, calls } = fakeIo();
    await expect(
      main(io, ["link", "rm", "https://f.eriz.test/a-Ab3xYz.txt"]),
    ).rejects.toMatchObject({
      message: "https://f.eriz.test/a-Ab3xYz.txt is a file url, not a link",
      exitCode: 2,
    });
    await expect(
      main(io, ["file", "get", "eriz.test/demo"]),
    ).rejects.toMatchObject({
      message: "eriz.test/demo is a link url, not a file",
      exitCode: 2,
    });
    expect(calls).toEqual([]);
  });

  // with the arguments swapped, the target url names no link
  it("refuses a url on a foreign host, sending nothing", async () => {
    const { io, calls } = fakeIo();
    await expect(
      main(io, [
        "link",
        "put",
        "https://eriz.test/demo",
        "https://x.test/demo",
      ]),
    ).rejects.toMatchObject({
      message:
        "https://x.test/demo is not a link url: those are on eriz.test or eriz.cc",
      exitCode: 2,
    });
    expect(calls).toEqual([]);
  });
});

describe("link add", () => {
  const created = {
    slug: "x",
    url: "https://example.com/",
    short: "https://eriz.test/x",
  };

  it("creates a link with a slug and expiry and prints its short url", async () => {
    const { io, calls, output } = fakeIo(files(created));
    await main(io, [
      "link",
      "add",
      "https://example.com/",
      "--slug",
      "x",
      "--expire",
      "7d",
    ]);
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/api/links",
        body: JSON.stringify({
          url: "https://example.com/",
          slug: "x",
          ttl: 604800,
        }),
      },
    ]);
    expect(output()).toBe("https://eriz.test/x\n");
  });

  it("prints the whole response under --json, through the l alias", async () => {
    const { io, calls, output } = fakeIo(files(created));
    await main(io, ["l", "add", "https://example.com/", "--json"]);
    expect(sent(calls)).toEqual(["POST /api/links"]);
    expect(JSON.parse(output())).toEqual(created);
  });
});

describe("file add", () => {
  it("uploads a file under its base name and prints the url", async () => {
    const dir = scratch({ "notes.md": "# hi" });
    const { io, calls, output } = fakeIo(
      files({
        name: "notes-Ab3xYz.md",
        url: "https://f.eriz.test/notes-Ab3xYz.md",
      }),
    );
    await main(io, ["file", "add", join(dir, "notes.md")]);
    expect(calls).toEqual([
      { method: "POST", path: "/api/files?name=notes.md", body: "<4 bytes>" },
    ]);
    expect(output()).toBe("https://f.eriz.test/notes-Ab3xYz.md\n");
  });

  it("names stdin paste.txt unless --name is given, and passes --exact", async () => {
    const { io, calls } = fakeIo(files({ name: "n", url: "u" }));
    await main(io, ["file", "add", "-"]);
    await main(io, ["f", "add", "-", "--name", "a.py", "--exact"]);
    expect(calls.map((c) => c.path)).toEqual([
      "/api/files?name=paste.txt",
      "/api/files?name=a.py&exact=1",
    ]);
  });

  it("refuses a directory, sending nothing", async () => {
    const dir = scratch({ "site/index.html": "<p>" });
    const { io, calls } = fakeIo();
    await expect(
      main(io, ["file", "add", join(dir, "site")]),
    ).rejects.toMatchObject({
      message: `can't upload a directory: ${join(dir, "site")}`,
      exitCode: 2,
    });
    expect(calls).toEqual([]);
  });

  it("passes a name with '/' to the api and reports its refusal", async () => {
    const { io, calls } = fakeIo(() =>
      Response.json(
        { error: "file name may not contain '/'" },
        { status: 400 },
      ),
    );
    await expect(
      main(io, ["file", "add", "-", "--name", "a/b.txt", "--exact"]),
    ).rejects.toThrow("file name may not contain '/'");
    expect(sent(calls)).toEqual(["POST /api/files?name=a%2Fb.txt&exact=1"]);
  });

  it("names a missing local path, as a usage error", async () => {
    const { io, calls } = fakeIo();
    await expect(
      main(io, ["file", "add", "/no/such/file"]),
    ).rejects.toMatchObject({
      message: "no such file: /no/such/file",
      exitCode: 2,
    });
    expect(calls).toEqual([]);
  });

  it("uploads stdin over the cap in parts", async () => {
    const { io, calls } = fakeIo(
      (call) => {
        if (call.path.startsWith("/api/uploads?")) {
          return { name: "big.bin", uploadId: "u/1" };
        }
        if (call.method === "PUT") return { partNumber: 1, etag: "e" };
        return { name: "big.bin", url: "https://f.eriz.test/big.bin" };
      },
      { stdin: async () => new Uint8Array(MAX_UPLOAD_BYTES + 1) },
    );
    await main(io, ["file", "add", "-", "--name", "big.bin", "--exact"]);
    const part = { partNumber: 1, etag: "e" };
    expect(calls.map((c) => `${c.method} ${c.path} ${c.body}`)).toEqual([
      "POST /api/uploads?name=big.bin&exact=1 null",
      "PUT /api/uploads/u%2F1/1?name=big.bin <50000000 bytes>",
      "PUT /api/uploads/u%2F1/2?name=big.bin <50000000 bytes>",
      "PUT /api/uploads/u%2F1/3?name=big.bin <1 bytes>",
      `POST /api/uploads/u%2F1/complete?name=big.bin ${JSON.stringify({ parts: [part, part, part] })}`,
    ]);
  });

  it("aborts the upload when a part fails", async () => {
    const { io, calls } = fakeIo(
      (call) => {
        if (call.path.startsWith("/api/uploads?")) {
          return { name: "big.bin", uploadId: "u1" };
        }
        if (call.method === "PUT") {
          return Response.json(
            { error: "the part was not stored" },
            { status: 400 },
          );
        }
        return {};
      },
      { stdin: async () => new Uint8Array(MAX_UPLOAD_BYTES + 1) },
    );
    await expect(
      main(io, ["file", "add", "-", "--name", "big.bin"]),
    ).rejects.toThrow("the part was not stored");
    expect(calls.at(-1)).toEqual({
      method: "DELETE",
      path: "/api/uploads/u1?name=big.bin",
      body: null,
    });
  });

  it("aborts the upload on ctrl-c and exits 130", async () => {
    const fake = fakeIo(
      (call) => {
        if (call.path.startsWith("/api/uploads?")) {
          return { name: "big.bin", uploadId: "u1", etag: null };
        }
        if (call.method === "PUT") {
          fake.interrupt();
          return { partNumber: 1, etag: "e" };
        }
        return new Response(null, { status: 204 });
      },
      { stdin: async () => new Uint8Array(MAX_UPLOAD_BYTES + 1) },
    );
    const error = await failed(
      main(fake.io, ["file", "add", "-", "--name", "big.bin"]),
    );
    expect(error).toMatchObject({ message: "interrupted", exitCode: 130 });
    expect(sent(fake.calls)).toEqual([
      "POST /api/uploads?name=big.bin",
      "PUT /api/uploads/u1/1?name=big.bin",
      "PUT /api/uploads/u1/2?name=big.bin",
      "DELETE /api/uploads/u1?name=big.bin",
    ]);
  });

  it("warns when the abort fails, still reporting the first error", async () => {
    const { io, errors } = fakeIo(
      (call) => {
        if (call.path.startsWith("/api/uploads?")) {
          return { name: "big.bin", uploadId: "u1", etag: null };
        }
        return Response.json(
          { error: call.method === "PUT" ? "part failed" : "r2 is down" },
          { status: 502 },
        );
      },
      { stdin: async () => new Uint8Array(MAX_UPLOAD_BYTES + 1) },
    );
    await expect(
      main(io, ["file", "add", "-", "--name", "big.bin"]),
    ).rejects.toThrow("part failed");
    expect(errors()).toBe(
      "warning: could not abort the unfinished upload: r2 is down\n",
    );
  });
});

describe("file put", () => {
  it("replaces a file in place", async () => {
    const dir = scratch({ "a.txt": "new" });
    const { io, calls, output } = fakeIo(
      files({
        name: "a-Ab3xYz.txt",
        url: "https://f.eriz.test/a-Ab3xYz.txt",
        expires: null,
      }),
    );
    await main(io, [
      "file",
      "put",
      join(dir, "a.txt"),
      "https://f.eriz.test/a-Ab3xYz.txt",
    ]);
    expect(sent(calls)).toEqual(["PUT /api/files/a-Ab3xYz.txt"]);
    expect(output()).toBe("https://f.eriz.test/a-Ab3xYz.txt\n");
  });

  // the expiry carries over a replace, so it is shown rather than kept silently
  it("prints the expiry the file keeps", async () => {
    const { io, output } = fakeIo(
      files({
        name: "a-Ab3xYz.txt",
        url: "https://f.eriz.test/a-Ab3xYz.txt",
        expires: "2027-01-01T00:00:00.000Z",
      }),
    );
    await main(io, ["file", "put", "-", "a-Ab3xYz.txt"]);
    expect(output()).toBe(
      "https://f.eriz.test/a-Ab3xYz.txt  (expires 2027-01-01 00:00)\n",
    );
  });

  it("sets or clears the expiry with --expire", async () => {
    const { io, calls } = fakeIo(files({ name: "n", url: "u", expires: null }));
    await main(io, ["file", "put", "-", "a-Ab3xYz.txt", "--expire", "1h"]);
    await main(io, ["f", "put", "-", "a-Ab3xYz.txt", "--expire", "never"]);
    expect(sent(calls)).toEqual([
      "PUT /api/files/a-Ab3xYz.txt?ttl=3600",
      "PUT /api/files/a-Ab3xYz.txt?ttl=none",
    ]);
  });

  // complete takes back the replaced file's etag, so a write in between aborts
  it("replaces a file over the cap in parts, completing against its etag", async () => {
    const { io, calls } = fakeIo(
      (call) => {
        if (call.path.startsWith("/api/uploads?")) {
          return { name: "a-Ab3xYz.txt", uploadId: "u1", etag: '"e1"' };
        }
        if (call.method === "PUT") return { partNumber: 1, etag: "p" };
        return { name: "a-Ab3xYz.txt", url: "u", expires: null };
      },
      { stdin: async () => new Uint8Array(MAX_UPLOAD_BYTES + 1) },
    );
    await main(io, ["file", "put", "-", "a-Ab3xYz.txt", "--expire", "never"]);
    expect(sent(calls)).toEqual([
      "POST /api/uploads?name=a-Ab3xYz.txt&exact=1&replace=1&ttl=none",
      "PUT /api/uploads/u1/1?name=a-Ab3xYz.txt",
      "PUT /api/uploads/u1/2?name=a-Ab3xYz.txt",
      "PUT /api/uploads/u1/3?name=a-Ab3xYz.txt",
      "POST /api/uploads/u1/complete?name=a-Ab3xYz.txt&etag=%22e1%22",
    ]);
  });

  it("refuses a directory, replacing nothing", async () => {
    const dir = scratch({ "a.txt": "x" });
    const { io, calls } = fakeIo();
    await expect(
      main(io, ["file", "put", dir, "a-Ab3xYz.txt"]),
    ).rejects.toMatchObject({
      message: `can't upload a directory: ${dir}`,
      exitCode: 2,
    });
    expect(sent(calls)).toEqual([]);
  });

  it("names a missing target, creating nothing", async () => {
    const { io, calls } = fakeIo();
    await expect(main(io, ["f", "put", "-", "none.txt"])).rejects.toThrow(
      "no such file: none.txt",
    );
    expect(sent(calls)).toEqual([]);
  });
});

describe("file get and edit", () => {
  it("writes a file's bytes to stdout or to a path", async () => {
    const { io, calls, output } = fakeIo(() => new Response("bytes"));
    await main(io, ["file", "get", "a-Ab3xYz.txt"]);
    expect(output()).toBe("bytes");
    const dir = scratch({});
    await main(io, [
      "f",
      "get",
      "https://f.eriz.test/a-Ab3xYz.txt",
      "-o",
      join(dir, "out"),
    ]);
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("bytes");
    expect(sent(calls)).toEqual([
      "GET /api/files/a-Ab3xYz.txt",
      "GET /api/files/a-Ab3xYz.txt",
    ]);
  });

  it("does not create the output path when the request fails", async () => {
    const { io } = fakeIo(() =>
      Response.json({ error: "no such file: a.txt" }, { status: 404 }),
    );
    const out = join(scratch({}), "out");
    await expect(main(io, ["file", "get", "a.txt", "-o", out])).rejects.toThrow(
      "no such file: a.txt",
    );
    expect(existsSync(out)).toBe(false);
  });

  it("leaves an existing output path whole when the body fails midway", async () => {
    const dir = scratch({ out: "precious" });
    const out = join(dir, "out");
    let during = "";
    const { io } = fakeIo(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("partial"));
            },
            pull(controller) {
              during = readFileSync(out, "utf8");
              controller.error(new Error("connection reset"));
            },
          }),
        ),
    );
    await expect(main(io, ["file", "get", "a.txt", "-o", out])).rejects.toThrow(
      "connection reset",
    );
    expect(during).toBe("precious");
    expect(readFileSync(out, "utf8")).toBe("precious");
    expect(readdirSync(dir)).toEqual(["out"]);
  });

  it("replaces an existing output path once the body is whole", async () => {
    const dir = scratch({ out: "old" });
    const { io } = fakeIo(() => new Response("new bytes"));
    await main(io, ["file", "get", "a.txt", "-o", join(dir, "out")]);
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("new bytes");
    expect(readdirSync(dir)).toEqual(["out"]);
  });

  const stored = () => new Response("old", { headers: { etag: '"e1"' } });

  // the etag the read sent rides back, so a save over a newer write fails
  it("saves an edited file back with PUT, if it is still the version read", async () => {
    const { io, calls, output } = fakeIo(
      (call) =>
        call.method === "GET"
          ? stored()
          : {
              name: "a.txt",
              url: "https://f.eriz.test/a.txt",
              expires: "2027-01-01T00:00:00.000Z",
            },
      { edit: (path) => writeFileSync(path, "new text") },
    );
    await main(io, ["file", "edit", "a.txt"]);
    expect(calls).toEqual([
      { method: "GET", path: "/api/files/a.txt", body: null },
      {
        method: "PUT",
        path: "/api/files/a.txt",
        body: "<8 bytes>",
        ifMatch: '"e1"',
      },
    ]);
    expect(output()).toBe(
      "https://f.eriz.test/a.txt  (expires 2027-01-01 00:00)\n",
    );
  });

  it("keeps the edit on disk when the save fails, naming its path", async () => {
    let opened = "";
    const { io } = fakeIo(
      (call) =>
        call.method === "GET"
          ? stored()
          : Response.json(
              { error: "'a.txt' changed since it was read" },
              { status: 412 },
            ),
      {
        edit: (path) => {
          opened = path;
          writeFileSync(path, "my edit");
        },
      },
    );
    const error = await failed(main(io, ["file", "edit", "a.txt"]));
    dirs.push(dirname(opened));
    expect(error).toMatchObject({
      message: `'a.txt' changed since it was read; the edit is kept at ${opened}`,
      exitCode: 1,
    });
    expect(readFileSync(opened, "utf8")).toBe("my edit");
  });

  it("refuses to replace a big file that changed since it was read", async () => {
    let opened = "";
    const { io, calls } = fakeIo(
      (call) => {
        if (call.method === "GET") return stored();
        if (call.path.startsWith("/api/uploads?")) {
          return { name: "a.txt", uploadId: "u1", etag: '"e2"' };
        }
        return new Response(null, { status: 204 });
      },
      {
        edit: (path) => {
          opened = path;
          writeFileSync(path, new Uint8Array(MAX_UPLOAD_BYTES + 1));
        },
      },
    );
    const error = await failed(main(io, ["file", "edit", "a.txt"]));
    dirs.push(dirname(opened));
    expect(error.message).toBe(
      `'a.txt' changed since it was read; the edit is kept at ${opened}`,
    );
    expect(sent(calls)).toEqual([
      "GET /api/files/a.txt",
      "POST /api/uploads?name=a.txt&exact=1&replace=1",
      "DELETE /api/uploads/u1?name=a.txt",
    ]);
  });

  it("leaves an unedited file alone, removing its copy", async () => {
    let opened = "";
    const { io, calls, output } = fakeIo(() => new Response("old"), {
      edit: (path) => {
        opened = path;
      },
    });
    await main(io, ["file", "edit", "f.eriz.test/a.txt"]);
    expect(sent(calls)).toEqual(["GET /api/files/a.txt"]);
    expect(output()).toBe("unchanged\n");
    expect(existsSync(dirname(opened))).toBe(false);
  });

  // changed is in both shapes, so a script can branch on it
  it("prints changed under --json either way", async () => {
    const saved = { name: "a.txt", url: "u", expires: null };
    const edits = ["x", null];
    const { io, output } = fakeIo(
      (call) => (call.method === "GET" ? stored() : saved),
      {
        edit: (path) => {
          const text = edits.shift();
          if (text) writeFileSync(path, text);
        },
      },
    );
    await main(io, ["file", "edit", "a.txt", "--json"]);
    await main(io, ["file", "edit", "a.txt", "--json"]);
    const lines = output().trim().split("\n");
    expect(lines.map((line): unknown => JSON.parse(line))).toEqual([
      { ...saved, changed: true },
      { name: "a.txt", changed: false },
    ]);
  });

  it("opens the file under its own name", async () => {
    let opened = "";
    const { io } = fakeIo(() => new Response("x"), {
      edit: (path) => {
        opened = path;
      },
    });
    await main(io, ["f", "edit", "index-Kk2mN3.css"]);
    expect(opened.endsWith("/index-Kk2mN3.css")).toBe(true);
  });
});

describe("link put, mv and rm", () => {
  it("points a link at a new url, the new url first", async () => {
    const { io, calls, output } = fakeIo(
      files({
        slug: "demo",
        url: "https://new.example/",
        short: "https://eriz.test/demo",
        expires: null,
      }),
    );
    await main(io, [
      "link",
      "put",
      "https://new.example/",
      "https://eriz.test/demo",
    ]);
    expect(calls).toEqual([
      {
        method: "PATCH",
        path: "/api/links/demo",
        body: JSON.stringify({ url: "https://new.example/" }),
      },
    ]);
    expect(output()).toBe("https://eriz.test/demo\n");
  });

  it("sets or clears the expiry with --expire, printing the one it keeps", async () => {
    const { io, calls, output } = fakeIo(
      files({
        slug: "demo",
        url: "https://new.example/",
        short: "https://eriz.test/demo",
        expires: "2027-01-01T00:00:00.000Z",
      }),
    );
    await main(io, ["l", "put", "https://new.example/", "demo"]);
    await main(io, [
      "l",
      "put",
      "https://new.example/",
      "demo",
      "--expire",
      "2w",
    ]);
    await main(io, [
      "l",
      "put",
      "https://new.example/",
      "demo",
      "--expire",
      "never",
    ]);
    expect(calls.map((c) => c.body)).toEqual([
      JSON.stringify({ url: "https://new.example/" }),
      JSON.stringify({ url: "https://new.example/", ttl: 1209600 }),
      JSON.stringify({ url: "https://new.example/", ttl: null }),
    ]);
    expect(output()).toBe(
      "https://eriz.test/demo  (expires 2027-01-01 00:00)\n".repeat(3),
    );
  });

  it("renames a link and prints its new short url", async () => {
    const { io, calls, output } = fakeIo(
      files({ slug: "new", url: "u", short: "https://eriz.test/new" }),
    );
    await main(io, ["l", "mv", "demo", "new"]);
    expect(calls).toEqual([
      {
        method: "PATCH",
        path: "/api/links/demo",
        body: JSON.stringify({ slug: "new" }),
      },
    ]);
    expect(output()).toBe("https://eriz.test/new\n");
  });

  it("removes several links by slug or url, without a lookup", async () => {
    const { io, calls, output } = fakeIo(
      () => new Response(null, { status: 204 }),
    );
    await main(io, ["link", "rm", "demo", "https://eriz.test/other"]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /api/links/demo",
      "DELETE /api/links/other",
    ]);
    expect(output()).toBe("removed demo\nremoved other\n");
  });

  it("prints the removed slugs under --json", async () => {
    const { io, output } = fakeIo(() => new Response(null, { status: 204 }));
    await main(io, ["link", "rm", "demo", "--json"]);
    expect(JSON.parse(output())).toEqual({ removed: ["demo"] });
  });

  it("takes no -r", async () => {
    const { io, calls } = fakeIo();
    await expect(main(io, ["link", "rm", "-r", "demo"])).rejects.toMatchObject({
      exitCode: 2,
    });
    expect(calls).toEqual([]);
  });
});

describe("file mv and rm", () => {
  it("renames a file with a fresh token unless --exact", async () => {
    const { io, calls, output } = fakeIo(
      files({ name: "b.txt", url: "https://f.eriz.test/b.txt" }),
    );
    await main(io, ["file", "mv", "a-Ab3xYz.txt", "b.txt"]);
    await main(io, [
      "f",
      "mv",
      "https://f.eriz.test/a-Ab3xYz.txt",
      "b.txt",
      "--exact",
    ]);
    expect(sent(calls)).toEqual([
      "PATCH /api/files/a-Ab3xYz.txt",
      "PATCH /api/files/a-Ab3xYz.txt",
    ]);
    expect(
      calls.filter((c) => c.method === "PATCH").map((c) => c.body),
    ).toEqual([
      JSON.stringify({ name: "b.txt", exact: false }),
      JSON.stringify({ name: "b.txt", exact: true }),
    ]);
    expect(output()).toBe(
      "https://f.eriz.test/b.txt\nhttps://f.eriz.test/b.txt\n",
    );
  });

  // the api's own 404 is the check, so no listing is read first
  it("reports the api's refusal of a missing file", async () => {
    const { io, calls } = fakeIo(() =>
      Response.json({ error: "no such file: none.txt" }, { status: 404 }),
    );
    await expect(main(io, ["file", "mv", "none.txt", "b.txt"])).rejects.toThrow(
      "no such file: none.txt",
    );
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "PATCH /api/files/none.txt",
    ]);
  });

  it("removes several files by name or url", async () => {
    const { io, calls, output } = fakeIo(
      () => new Response(null, { status: 204 }),
    );
    await main(io, [
      "file",
      "rm",
      "a-Ab3xYz.txt",
      "https://f.eriz.test/index-Q2w3E4.html",
    ]);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /api/files/a-Ab3xYz.txt",
      "DELETE /api/files/index-Q2w3E4.html",
    ]);
    expect(output()).toBe("removed a-Ab3xYz.txt\nremoved index-Q2w3E4.html\n");
  });

  // under --json the removed list still goes out before the error
  it("stops at a missing file, reporting what it removed", async () => {
    const missing = (call: { path: string }) =>
      call.path.endsWith("none.txt")
        ? Response.json({ error: "no such file: none.txt" }, { status: 404 })
        : new Response(null, { status: 204 });
    for (const json of [false, true]) {
      const { io, calls, output } = fakeIo(missing);
      const argv = ["f", "rm", "a-Ab3xYz.txt", "none.txt", "b.txt"];
      await expect(main(io, json ? [...argv, "--json"] : argv)).rejects.toThrow(
        "no such file: none.txt",
      );
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        "DELETE /api/files/a-Ab3xYz.txt",
        "DELETE /api/files/none.txt",
      ]);
      expect(output()).toBe(
        json ? '{"removed":["a-Ab3xYz.txt"]}\n' : "removed a-Ab3xYz.txt\n",
      );
    }
  });

  it("prints the removed names under --json", async () => {
    const { io, output } = fakeIo(() => new Response(null, { status: 204 }));
    await main(io, ["file", "rm", "a-Ab3xYz.txt", "--json"]);
    expect(JSON.parse(output())).toEqual({ removed: ["a-Ab3xYz.txt"] });
  });
});

describe("ls", () => {
  it("prints links only, newest first", async () => {
    const { io, output } = fakeIo();
    await main(io, ["link", "ls"]);
    expect(output()).toBe(
      "2026-12-01 10:00  https://eriz.test/demo  -> https://example.com/\n",
    );
  });

  it("prints files only, newest first", async () => {
    const { io, output } = fakeIo();
    await main(io, ["f", "ls"]);
    expect(output()).toBe(
      [
        "2026-12-03 10:00  https://f.eriz.test/index-Q2w3E4.html  10 B",
        "2026-12-03 09:00  https://f.eriz.test/index-Kk2mN3.css  10 B",
        "2026-12-02 10:00  https://f.eriz.test/a-Ab3xYz.txt  2 KB  (expires 2027-01-01 00:00)",
        "",
      ].join("\n"),
    );
  });

  it("lists files under a name prefix", async () => {
    const { io, output } = fakeIo();
    await main(io, ["file", "ls", "index"]);
    expect(output()).toBe(
      [
        "2026-12-03 10:00  https://f.eriz.test/index-Q2w3E4.html  10 B",
        "2026-12-03 09:00  https://f.eriz.test/index-Kk2mN3.css  10 B",
        "",
      ].join("\n"),
    );
  });

  it("filters by prefix and prints that kind's records as json", async () => {
    const { io, output } = fakeIo();
    await main(io, ["l", "ls", "de", "--json"]);
    await main(io, ["file", "ls", "a-", "--json"]);
    const [links, matched] = output().split("\n");
    expect(JSON.parse(links!)).toEqual(LIST.links);
    expect(JSON.parse(matched!)).toEqual([LIST.files[2]]);
  });

  it("says so when nothing matches", async () => {
    const { io, output } = fakeIo();
    await main(io, ["link", "ls", "zzz"]);
    await main(io, ["file", "ls", "zzz"]);
    expect(output()).toBe("(empty)\n(empty)\n");
  });
});
