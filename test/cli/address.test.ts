import { describe, it, expect } from "vitest";
import {
  parseDuration,
  parseExpiry,
  parseName as parse,
} from "../../cli/address.ts";

describe("parseName", () => {
  const parseName = (kind: "link" | "file", text: string) =>
    parse(kind, text, "https://eriz.cc");

  it("takes a bare name as it is", () => {
    expect(parseName("link", "demo")).toBe("demo");
    expect(parseName("file", "a.txt")).toBe("a.txt");
  });

  // a '/' in a bare name is left for the api to reject
  it("leaves a bare file name with '/' for the api", () => {
    expect(parseName("file", "site/a.css")).toBe("site/a.css");
  });

  it("reads full urls, decoding the name", () => {
    expect(parseName("link", "https://eriz.cc/demo")).toBe("demo");
    expect(parseName("link", "https://eriz.cc/demo/")).toBe("demo");
    expect(parseName("file", "https://f.eriz.cc/a%20b.txt")).toBe("a b.txt");
  });

  it("reads a url without its scheme", () => {
    expect(parseName("link", "eriz.cc/demo")).toBe("demo");
    expect(parseName("file", "f.eriz.cc/a.txt")).toBe("a.txt");
  });

  it("rejects a url of the other kind, saying which it is", () => {
    expect(() => parseName("link", "https://f.eriz.cc/a.txt")).toThrow(
      expect.objectContaining({
        message: "https://f.eriz.cc/a.txt is a file url, not a link",
        exitCode: 2,
      }),
    );
    expect(() => parseName("file", "eriz.cc/demo")).toThrow(
      expect.objectContaining({
        message: "eriz.cc/demo is a link url, not a file",
        exitCode: 2,
      }),
    );
  });

  // a swapped argument must not resolve to a record of the same name
  it("rejects a url on any other host", () => {
    expect(() => parseName("link", "https://example.com/demo")).toThrow(
      expect.objectContaining({
        message:
          "https://example.com/demo is not a link url: those are on eriz.cc",
        exitCode: 2,
      }),
    );
    expect(() => parseName("file", "f.example.com/a.txt")).toThrow(
      expect.objectContaining({
        message:
          "f.example.com/a.txt is not a file url: those are on f.eriz.cc",
        exitCode: 2,
      }),
    );
  });

  it("accepts the base's hosts as well as eriz.cc's", () => {
    const local = "http://localhost:8787";
    expect(parse("link", "http://localhost:8787/demo", local)).toBe("demo");
    expect(parse("file", "http://f.localhost:8787/a.txt", local)).toBe("a.txt");
    expect(parse("link", "https://eriz.cc/demo", local)).toBe("demo");
    expect(parse("file", "f.eriz.cc/a.txt", local)).toBe("a.txt");
    expect(() => parse("link", "https://localhost/demo", local)).toThrow(
      "https://localhost/demo is not a link url: those are on localhost:8787 or eriz.cc",
    );
    expect(() => parse("file", "http://localhost:8787/a.txt", local)).toThrow(
      "http://localhost:8787/a.txt is a link url, not a file",
    );
  });

  it("rejects an empty or undecodable name", () => {
    for (const text of ["", "https://eriz.cc/"]) {
      expect(() => parseName("link", text)).toThrow(/not a valid link/);
    }
    for (const text of ["", "f.eriz.cc/", "https://f.eriz.cc/%E0"]) {
      expect(() => parseName("file", text)).toThrow(/not a valid file/);
    }
  });
});

describe("parseDuration", () => {
  it("turns a number and unit into seconds", () => {
    expect(parseDuration("30m")).toBe(1800);
    expect(parseDuration("12h")).toBe(43200);
    expect(parseDuration("7d")).toBe(604800);
    expect(parseDuration("2w")).toBe(1209600);
  });

  it("rejects anything else, and anything under a minute", () => {
    for (const text of ["7", "d", "1.5h", "7days", ""]) {
      expect(() => parseDuration(text)).toThrow(/--expire takes/);
    }
    expect(() => parseDuration("0m")).toThrow("--expire must be at least 1m");
  });
});

describe("parseExpiry", () => {
  it("reads never as no expiry and anything else as a duration", () => {
    expect(parseExpiry("never")).toBeNull();
    expect(parseExpiry("2w")).toBe(1209600);
    expect(() => parseExpiry("forever")).toThrow(/--expire takes/);
  });
});
