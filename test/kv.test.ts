import { describe, it, expect, beforeEach, vi } from "vitest";
import { env, resetStorage } from "./helpers";
import {
  MAX_PUT_BYTES,
  deleteExpiredFiles,
  isExpired,
  listAllFiles,
  renameFile,
} from "../src/store/files";
import { listLinks } from "../src/store/links";

beforeEach(resetStorage);

const ANY_ISO = expect.any(String) as unknown as string;

describe("isExpired", () => {
  it("treats a past or present stamp as expired and a future one as live", () => {
    const now = Date.parse("2026-12-29T12:00:00.000Z");
    expect(isExpired("2026-12-29T11:59:59.000Z", now)).toBe(true);
    expect(isExpired("2026-12-29T12:00:00.000Z", now)).toBe(true);
    expect(isExpired("2026-12-29T12:00:01.000Z", now)).toBe(false);
    expect(isExpired(null, now)).toBe(false);
  });

  it("never expires an unparseable stamp", () => {
    expect(isExpired("soon")).toBe(false);
  });
});

describe("listAllFiles", () => {
  it("reports size, created and expires", async () => {
    await env.FILES.put("a.txt", "abc", {
      customMetadata: {
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    });
    await env.FILES.put("index.html", "<p>hi</p>");

    expect(await listAllFiles(env.FILES)).toEqual([
      {
        name: "a.txt",
        size: 3,
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
      { name: "index.html", size: 9, created: ANY_ISO, expires: null },
    ]);
  });
});

describe("listLinks", () => {
  it("reads the expiry mirrored into metadata", async () => {
    await env.LINKS.put("soon", "https://example.com", {
      metadata: {
        url: "https://example.com",
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    });
    expect(await listLinks(env.LINKS)).toEqual([
      {
        name: "soon",
        url: "https://example.com",
        created: "2026-01-01T00:00:00.000Z",
        expires: "2099-01-01T00:00:00.000Z",
      },
    ]);
  });
});

describe("renameFile", () => {
  // a rename copies with one put, which r2 caps, so a bigger file never starts
  it("refuses a file over the single-put cap instead of throwing", async () => {
    const put = vi.fn();
    const cancel = vi.fn();
    const bucket = {
      get: () => ({
        key: "big.bin",
        size: MAX_PUT_BYTES + 1,
        uploaded: new Date(),
        customMetadata: {},
        body: { cancel },
      }),
      head: () => null,
      put,
    } as unknown as R2Bucket;
    expect(await renameFile(bucket, "big.bin", "other.bin")).toBe("too large");
    expect(put).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalled();
  });
});

describe("deleteExpiredFiles", () => {
  it("deletes only files whose expiry has passed", async () => {
    await env.FILES.put("old.txt", "x", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    await env.FILES.put("new.txt", "x", {
      customMetadata: { expires: "2099-01-01T00:00:00.000Z" },
    });
    await env.FILES.put("keep.txt", "x");

    expect(await deleteExpiredFiles(env.FILES)).toEqual(["old.txt"]);
    const left = (await listAllFiles(env.FILES)).map((file) => file.name);
    expect(left.sort()).toEqual(["keep.txt", "new.txt"]);
  });
});
