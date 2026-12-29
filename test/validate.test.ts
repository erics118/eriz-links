import { describe, it, expect } from "vitest";
import {
  fileNameError,
  linkUrlError,
  newFileNameError,
  slugError,
  ttlError,
} from "../src/shared/validate";
import { MAX_TTL_SECONDS } from "../src/shared/limits";

describe("fileNameError", () => {
  it("accepts a flat name", () => {
    expect(fileNameError("a.txt")).toBeNull();
    expect(fileNameError(".env")).toBeNull();
  });

  it("rejects an empty name and any '/'", () => {
    expect(fileNameError("")).toBe("file name may not be empty");
    for (const name of ["a/b.txt", "/a", "a/", "a//b"]) {
      expect(fileNameError(name)).toBe("file name may not contain '/'");
    }
  });

  it("rejects a dot-only name", () => {
    for (const name of [".", "..", "..."]) {
      expect(fileNameError(name)).toBe(`'${name}' is reserved`);
    }
  });

  it("rejects a name over r2's 1024-byte key limit", () => {
    expect(fileNameError("a".repeat(1024))).toBeNull();
    expect(fileNameError("a".repeat(1025))).toBe(
      "file name exceeds 1024 bytes",
    );
  });
});

describe("newFileNameError", () => {
  it("accepts what fileNameError does, astral characters included", () => {
    for (const name of ["a.txt", ".env", "café.txt", "😀.txt", "a b"]) {
      expect(newFileNameError(name)).toBeNull();
    }
    expect(newFileNameError("a/b")).toBe("file name may not contain '/'");
  });

  it("rejects a control character", () => {
    for (const name of ["a\nb", "a\r", "\tx", "\u0000", "\u001f", "a\u007f"]) {
      expect(newFileNameError(name)).toBe(
        "file name may not contain a control character",
      );
    }
  });

  it("rejects a lone surrogate", () => {
    for (const name of ["\ud800", "a\udc00b", "\ude00\ud83d"]) {
      expect(newFileNameError(name)).toBe(
        "file name must be well-formed unicode",
      );
    }
  });

  // a file stored before the rule must stay readable and deletable
  it("leaves fileNameError, the read-side rule, alone", () => {
    expect(fileNameError("a\nb")).toBeNull();
    expect(fileNameError("\ud800")).toBeNull();
  });
});

describe("ttlError", () => {
  it("allows no ttl or a whole number of seconds from 60", () => {
    expect(ttlError(undefined)).toBeNull();
    expect(ttlError(60)).toBeNull();
  });

  it("rejects anything else", () => {
    for (const ttl of [59, 1.5, -1, Number.NaN, "3600", null]) {
      expect(ttlError(ttl)).toBe(
        "ttl must be a whole number of seconds, at least 60",
      );
    }
  });

  // a larger ttl overflows the date an expiry stamp is built from
  it("caps a ttl at ten years", () => {
    expect(ttlError(MAX_TTL_SECONDS)).toBeNull();
    for (const ttl of [MAX_TTL_SECONDS + 1, 1e300]) {
      expect(ttlError(ttl)).toBe(
        `ttl may not exceed ${MAX_TTL_SECONDS} seconds (ten years)`,
      );
    }
  });
});

describe("slugError", () => {
  // kv throws on a longer key
  it("caps a slug at kv's 512-byte key limit", () => {
    expect(slugError("a".repeat(512))).toBeNull();
    expect(slugError("a".repeat(513))).toBe("slug exceeds 512 bytes");
  });
});

describe("linkUrlError", () => {
  // the url shares kv's 1024-byte metadata with two 24-character stamps
  it("caps the json-escaped url at 940 bytes", () => {
    const base = "https://example.com/";
    expect(linkUrlError(base + "a".repeat(938 - base.length))).toBeNull();
    expect(linkUrlError(base + "a".repeat(939 - base.length))).toBe(
      "url exceeds 940 bytes",
    );
  });
});
