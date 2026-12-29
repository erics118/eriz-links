import { describe, it, expect, beforeEach } from "vitest";
import { emptyList, mountWith } from "./harness";

const LIST = emptyList();

const form = (id: string) => document.getElementById(id) as HTMLFormElement;
const pill = (kind: string) =>
  document.querySelector<HTMLButtonElement>(`.pill[data-kind="${kind}"]`)!;
const visible = () =>
  ["link-form", "file-form", "paste-form"].filter((id) => !form(id).hidden);
const visibleList = () =>
  [...document.querySelectorAll<HTMLElement>(".records")]
    .filter((s) => !s.hidden)
    .map((s) => s.querySelector("ul")!.id);
const file = (name: string) => ({
  name,
  url: `https://f.eriz.cc/${name}`,
  size: 1,
  created: null,
  expires: null,
});

beforeEach(() => mountWith(LIST));

describe("the create-form pills", () => {
  it("shows only the link form and link list to start", () => {
    expect(visible()).toEqual(["link-form"]);
    expect(visibleList()).toEqual(["links"]);
    expect(pill("link").getAttribute("aria-pressed")).toBe("true");
  });

  it("swaps forms and list together", () => {
    pill("file").click();
    expect(visible()).toEqual(["file-form", "paste-form"]);
    expect(visibleList()).toEqual(["files"]);

    pill("link").click();
    expect(visible()).toEqual(["link-form"]);
    expect(visibleList()).toEqual(["links"]);
  });

  it("opens on the pill the url's hash names", async () => {
    await mountWith(LIST, undefined, "#file");
    expect(visible()).toEqual(["file-form", "paste-form"]);
    expect(visibleList()).toEqual(["files"]);
  });

  it("follows a hash changed later", async () => {
    location.hash = "file";
    await new Promise((r) => setTimeout(r, 0));
    expect(visible()).toEqual(["file-form", "paste-form"]);
  });

  // the pill a click chose lives in the hash, which the next mount must clear
  it("starts on link after an earlier mount chose file", async () => {
    pill("file").click();
    await mountWith(LIST);
    expect(visible()).toEqual(["link-form"]);
  });

  // hidden rather than unrendered: load() fills both, so switching back needs no request
  it("keeps the hidden list populated", async () => {
    await mountWith({ ...LIST, files: [file("a.txt"), file("b.txt")] });
    expect(document.querySelectorAll("#files li")).toHaveLength(2);
    expect(visibleList()).toEqual(["links"]);
  });

  it("marks only the chosen pill as pressed", () => {
    pill("file").click();
    const pressed = [...document.querySelectorAll(".pill")].filter(
      (p) => p.getAttribute("aria-pressed") === "true",
    );
    expect(pressed).toHaveLength(1);
    expect(pressed[0]!.getAttribute("data-kind")).toBe("file");
  });

  it("keeps both lists in the dom and needs no headings", () => {
    for (const id of ["links", "files"]) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(document.querySelectorAll("h2")).toHaveLength(0);
  });
});

describe("the pill counts", () => {
  const countOf = (kind: string) =>
    pill(kind).querySelector(".count")!.textContent;

  it("counts the rows behind each pill", async () => {
    await mountWith({
      ...LIST,
      links: [
        { slug: "a", url: "https://example.com/a", short: "https://eriz.cc/a" },
        { slug: "b", url: "https://example.com/b", short: "https://eriz.cc/b" },
      ],
      files: [file("one.txt"), file("a.html"), file("b.css")],
    });
    expect(countOf("link")).toBe("2");
    expect(countOf("file")).toBe("3");
  });

  it("shows zero rather than blank for an empty kind", () => {
    expect(countOf("link")).toBe("0");
    expect(countOf("file")).toBe("0");
  });
});
