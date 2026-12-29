import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { emptyList, mountWith, calls, settle } from "./harness";

const CREATED = new Date(2026, 7, 2, 14, 31);

const LIST = {
  ...emptyList(),
  links: [
    {
      slug: "demo",
      url: "https://example.com/demo",
      short: "https://eriz.cc/demo",
      created: CREATED.toISOString(),
    },
  ],
  files: [
    {
      name: "aaaaaa-report.txt",
      url: "https://f.eriz.cc/aaaaaa-report.txt",
      created: CREATED.toISOString(),
    },
  ],
};

const mount = () => mountWith(LIST);

const modal = () => document.querySelector(".modal");
const fields = () =>
  document.querySelectorAll<HTMLInputElement>(".modal input");
const editButton = (list: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(`#${list} li button`)].find(
    (b) => b.textContent === "edit",
  )!;
const deleteButton = (list: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(`#${list} li button`)].find(
    (b) => b.textContent === "delete",
  )!;
const created = (list: string) =>
  document.querySelector(`#${list} li .created`)?.textContent;
const modalAction = (label: string) =>
  [
    ...document.querySelectorAll<HTMLButtonElement>(".modal .actions button"),
  ].find((b) => b.textContent === label)!;
const patches = () => calls.filter((c) => c.method === "PATCH");
const deletes = () => calls.filter((c) => c.method === "DELETE");
const press = (key: string, on: EventTarget) =>
  on.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
const status = () => document.getElementById("status") as HTMLElement;

beforeEach(mount);

describe("load", () => {
  // load() swallows a thrown error into the status text
  // nothing else in this file asserts a clean load, so this does
  it("completes without leaving the status in an error state", () => {
    expect(status().textContent).toBe("");
    expect(status().className).not.toContain("error");
  });

  it("shows who is signed in beside a sign-out link to access's logout", () => {
    expect(document.getElementById("who")!.textContent).toBe(
      "signed in as dev@localhost",
    );
    const signOut = document.getElementById("sign-out") as HTMLAnchorElement;
    expect(signOut.getAttribute("href")).toBe("/cdn-cgi/access/logout");
    expect(signOut.textContent).toBe("sign out");
  });

  it("shows the creation time in local time, to the minute", () => {
    expect(created("links")).toBe("2026-08-02 14:31");
    expect(created("files")).toBe("2026-08-02 14:31");
  });

  it("groups the timestamp and the controls into one .meta", () => {
    const meta = document.querySelector("#links li .meta")!;
    expect(meta.querySelector(".created")).not.toBeNull();
    expect(
      [...meta.querySelectorAll("button")].map((b) => b.textContent),
    ).toEqual(["copy", "edit", "delete"]);
    expect(meta.querySelector(".name")).toBeNull();
    expect(meta.querySelector(".target")).toBeNull();
  });

  it("leaves the cell empty for a record with no creation time", async () => {
    await mountWith({
      ...LIST,
      links: [{ slug: "old", url: "https://e.co/" }],
    });
    expect(created("links")).toBe("");
  });

  // a failed load surfaces its error instead of leaving a blank page
  it("shows a failed load's error", async () => {
    await mountWith(LIST, (path) =>
      path === "/api/list"
        ? { ok: false, status: 500, json: async () => ({ error: "down" }) }
        : undefined,
    );
    expect(status().className).toContain("error");
    expect(status().textContent).toBe("down");
  });
});

describe("the edit modal", () => {
  it("is not in the dom until something is edited", () => {
    expect(modal()).toBeNull();
  });

  it("opens prefilled with the record's current values", () => {
    editButton("links").click();
    expect(modal()).not.toBeNull();
    expect((modal() as HTMLElement).hidden).toBe(false);
    expect([...fields()].map((i) => i.value)).toEqual([
      "demo",
      "https://example.com/demo",
    ]);
  });

  // enter must send the edited values and close the modal
  // the prefill comes from an eventually consistent listing, so an untouched
  // field is left out rather than resent and allowed to revert a newer edit
  it("closes on enter, and sends only the edited field", async () => {
    editButton("links").click();
    fields()[0]!.value = "demo-";
    press("Enter", fields()[0]!);
    await settle();

    expect((modal() as HTMLElement).hidden).toBe(true);
    expect(patches()).toEqual([
      {
        path: "/api/links/demo",
        method: "PATCH",
        body: JSON.stringify({ slug: "demo-" }),
      },
    ]);
  });

  it("closes without a request when nothing was changed", async () => {
    editButton("links").click();
    press("Enter", fields()[0]!);
    await settle();

    expect((modal() as HTMLElement).hidden).toBe(true);
    expect(patches()).toEqual([]);
  });

  // compared before trimming, so stray whitespace in a stored value is left alone
  it("sends nothing for an untouched value with surrounding whitespace", async () => {
    await mountWith({
      ...LIST,
      links: [{ ...LIST.links[0]!, url: "https://example.com/demo " }],
    });
    editButton("links").click();
    press("Enter", fields()[0]!);
    await settle();
    expect(patches()).toEqual([]);
  });

  it("trims an edited value before sending it", async () => {
    editButton("links").click();
    fields()[1]!.value = "  https://example.com/new  ";
    press("Enter", fields()[0]!);
    await settle();
    expect(patches()[0]!.body).toBe(
      JSON.stringify({ url: "https://example.com/new" }),
    );
  });

  it("closes on escape without sending anything", async () => {
    editButton("links").click();
    fields()[0]!.value = "discarded";
    press("Escape", document);
    await settle();

    expect((modal() as HTMLElement).hidden).toBe(true);
    expect(patches()).toEqual([]);
  });

  it("closes on a backdrop press but not a press inside the box", async () => {
    editButton("links").click();
    // a press that begins and ends inside the box must not dismiss
    const box = document.querySelector(".modal-box")!;
    box.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    box.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect((modal() as HTMLElement).hidden).toBe(false);

    // a press that begins and ends on the backdrop dismisses
    modal()!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    modal()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect((modal() as HTMLElement).hidden).toBe(true);
    expect(patches()).toEqual([]);
  });

  // a drag-select from a field that releases on the backdrop must not discard
  it("stays open when a drag from a field ends on the backdrop", async () => {
    editButton("links").click();
    fields()[0]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    modal()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect((modal() as HTMLElement).hidden).toBe(false);
    expect(patches()).toEqual([]);
  });

  it("labels the dialog by its heading", () => {
    editButton("links").click();
    const box = document.querySelector(".modal-box")!;
    const heading = box.querySelector("h2")!;
    expect(heading.id).toBeTruthy();
    expect(box.getAttribute("aria-labelledby")).toBe(heading.id);
  });

  it("marks the page inert while open and restores it on close", async () => {
    editButton("links").click();
    expect(document.getElementById("pills")!.hasAttribute("inert")).toBe(true);
    // the live status region stays announceable, never inert
    expect(document.getElementById("status")!.hasAttribute("inert")).toBe(
      false,
    );
    press("Escape", document);
    await settle();
    expect(document.getElementById("pills")!.hasAttribute("inert")).toBe(false);
  });

  it("cycles tab focus back into the dialog", () => {
    editButton("links").click();
    const items = [
      ...document.querySelectorAll<HTMLElement>(
        ".modal-box button, .modal-box input, .modal-box textarea",
      ),
    ];
    items[items.length - 1]!.focus();
    press("Tab", items[items.length - 1]!);
    expect(document.activeElement).toBe(items[0]);
  });

  // the request runs while the modal is open, so a failure has to keep it there
  it("keeps the modal open and shows the error when the patch fails", async () => {
    await mountWith(LIST, (_path, init) =>
      init.method === "PATCH"
        ? { ok: false, status: 500, json: async () => ({ error: "nope" }) }
        : undefined,
    );
    editButton("links").click();
    fields()[0]!.value = "demo-";
    press("Enter", fields()[0]!);
    await settle();

    expect((modal() as HTMLElement).hidden).toBe(false);
    expect(status().className).toContain("error");
    expect(status().textContent).toBe("nope");
    expect(patches()).toHaveLength(1);
  });

  it("does not stack a second modal", () => {
    editButton("links").click();
    editButton("links").click();
    expect(document.querySelectorAll(".modal")).toHaveLength(1);
    expect(fields()).toHaveLength(2);
  });

  // the box is rebuilt per open, so the field count has to follow the record
  it("shows one field for a file and two for a link", async () => {
    editButton("links").click();
    expect(fields()).toHaveLength(2);
    press("Escape", document);
    await settle();

    editButton("files").click();
    expect(fields()).toHaveLength(1);
    expect(fields()[0]!.value).toBe("aaaaaa-report.txt");
  });

  it("keeps enter away from firefox's form history", () => {
    editButton("links").click();
    for (const input of fields()) {
      expect(input.getAttribute("autocomplete")).toBe("off");
    }
  });
});

describe("the upload form", () => {
  // enough of a File for upload(): a size, a name and slice for the parts
  function fakeFile(size: number, name = "big.bin") {
    return {
      name,
      size,
      slice: (start: number, end: number) => ({
        size: Math.min(end, size) - start,
      }),
    };
  }
  function pick(...files: ReturnType<typeof fakeFile>[]): void {
    const input = document.getElementById("file-input") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: files, configurable: true });
  }
  const submitUpload = () =>
    document
      .getElementById("file-form")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
  const uploadPath = () =>
    calls.find((c) => c.path.startsWith("/api/files"))!.path;
  // the upload chain awaits once per request, so let every turn run
  const drain = async () => {
    for (let i = 0; i < 20; i++) await settle();
  };

  it("uploads a file under the cap in one request", async () => {
    pick(fakeFile(1024));
    submitUpload();
    await drain();
    expect(uploadPath()).toBe("/api/files?name=big.bin");
  });

  // the cap comes from /api/list, so this also proves the page read it
  it("uploads a file over the cap in parts", async () => {
    await mountWith(LIST, (path) => {
      if (path.startsWith("/api/uploads?")) {
        return { json: async () => ({ name: "big.bin", uploadId: "u1" }) };
      }
      if (/^\/api\/uploads\/u1\/\d/.test(path)) {
        return { json: async () => ({ partNumber: 1, etag: "e" }) };
      }
      return undefined;
    });
    pick(fakeFile(LIST.maxUploadBytes + 1));
    submitUpload();
    await drain();
    expect(calls.map((c) => `${c.method} ${c.path.split("?")[0]}`)).toEqual([
      "GET /api/list",
      "POST /api/uploads",
      "PUT /api/uploads/u1/1",
      "PUT /api/uploads/u1/2",
      "PUT /api/uploads/u1/3",
      "POST /api/uploads/u1/complete",
      "GET /api/list",
    ]);
  });

  it("appends &exact=1 when the no-slug box is checked", async () => {
    (document.getElementById("file-exact") as HTMLInputElement).checked = true;
    pick(fakeFile(1024));
    submitUpload();
    await drain();
    expect(uploadPath()).toContain("&exact=1");
  });

  it("omits &exact=1 when the no-slug box is unchecked", async () => {
    pick(fakeFile(1024));
    submitUpload();
    await drain();
    expect(uploadPath()).not.toContain("&exact=1");
  });

  it("sends the chosen expiry as a ttl", async () => {
    (document.getElementById("file-expire") as HTMLSelectElement).value =
      "3600";
    pick(fakeFile(1024));
    submitUpload();
    await drain();
    expect(uploadPath()).toContain("&ttl=3600");
  });

  it("offers the same expiry choices on every create form", () => {
    for (const id of ["link-expire", "file-expire", "paste-expire"]) {
      const select = document.getElementById(id) as HTMLSelectElement;
      expect([...select.options].map((o) => [o.value, o.text])).toEqual([
        ["", "never expires"],
        ["3600", "1 hour"],
        ["86400", "1 day"],
        ["604800", "7 days"],
        ["2592000", "30 days"],
      ]);
    }
  });

  // the server answers for a multipart upload as each part lands
  const multipart = (etag: string | null, failPart = false) =>
    mountWith(LIST, (path, init) => {
      if (path.startsWith("/api/uploads?")) {
        return {
          json: async () => ({ name: "big.bin", uploadId: "u1", etag }),
        };
      }
      if (/^\/api\/uploads\/u1\/\d/.test(path)) {
        seen.push(status().textContent ?? "");
        if (failPart) {
          return {
            ok: false,
            status: 502,
            json: async () => ({ error: "part failed" }),
          };
        }
        return { json: async () => ({ partNumber: 1, etag: "e" }) };
      }
      if (path.startsWith("/api/uploads/u1/complete")) {
        return { json: async () => ({ name: "big.bin" }) };
      }
      if (init.method === "DELETE") return { status: 204 };
      return undefined;
    });
  let seen: string[] = [];

  it("shows each part's progress", async () => {
    seen = [];
    await multipart(null);
    pick(fakeFile(LIST.maxUploadBytes + 1));
    submitUpload();
    await drain();
    expect(seen).toEqual([
      "uploading big.bin: part 1 of 3",
      "uploading big.bin: part 2 of 3",
      "uploading big.bin: part 3 of 3",
    ]);
    expect(status().textContent).toBe("uploaded big.bin");
  });

  it("aborts the upload when a part fails", async () => {
    await multipart(null, true);
    pick(fakeFile(LIST.maxUploadBytes + 1));
    submitUpload();
    await drain();
    expect(deletes().map((c) => c.path)).toEqual([
      "/api/uploads/u1?name=big.bin",
    ]);
    expect(status().textContent).toBe("part failed");
  });

  describe("replace", () => {
    function choose(file: ReturnType<typeof fakeFile>) {
      vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(
        function (this: HTMLInputElement) {
          Object.defineProperty(this, "files", { value: [file] });
          this.dispatchEvent(new Event("change"));
        },
      );
    }
    const replaceButton = () =>
      [
        ...document.querySelectorAll<HTMLButtonElement>("#files li button"),
      ].find((b) => b.textContent === "replace")!;

    afterEach(() => vi.restoreAllMocks());

    it("replaces a file under the cap with one PUT", async () => {
      choose(fakeFile(1024));
      replaceButton().click();
      await drain();
      expect(calls.filter((c) => c.method !== "GET")).toEqual([
        {
          path: "/api/files/aaaaaa-report.txt",
          method: "PUT",
          body: expect.anything(),
        },
      ]);
      expect(status().textContent).toBe("replaced aaaaaa-report.txt");
    });

    // complete takes back the replaced file's etag, so a write in between aborts it
    it("replaces a file over the cap in parts, completing against its etag", async () => {
      await multipart('"e1"');
      choose(fakeFile(LIST.maxUploadBytes + 1));
      replaceButton().click();
      await drain();
      const posts = calls.filter((c) => c.method === "POST").map((c) => c.path);
      expect(posts).toEqual([
        "/api/uploads?name=aaaaaa-report.txt&replace=1",
        "/api/uploads/u1/complete?name=big.bin&etag=%22e1%22",
      ]);
    });
  });
});

describe("the link and paste forms", () => {
  const submit = (id: string) =>
    document
      .getElementById(id)!
      .dispatchEvent(new Event("submit", { cancelable: true }));

  it("sends a link's chosen expiry as a ttl", async () => {
    (document.getElementById("link-url") as HTMLInputElement).value =
      "https://example.com/x";
    (document.getElementById("link-expire") as HTMLSelectElement).value =
      "86400";
    submit("link-form");
    await settle();
    const post = calls.find((c) => c.path === "/api/links")!;
    expect(post.body).toBe(
      JSON.stringify({ url: "https://example.com/x", ttl: 86400 }),
    );
  });

  it("uploads pasted text as paste.txt by default", async () => {
    (document.getElementById("paste-body") as HTMLTextAreaElement).value =
      "hello";
    submit("paste-form");
    await settle();
    expect(calls.find((c) => c.path.startsWith("/api/files"))!.path).toBe(
      "/api/files?name=paste.txt",
    );
  });
});

describe("editing a file", () => {
  const TEXT = {
    name: "a.txt",
    url: "https://f.eriz.cc/a.txt",
    size: 12,
    created: null,
    expires: null,
  };
  const textarea = () =>
    document.querySelector<HTMLTextAreaElement>(".modal textarea");

  it("renames with the exact name typed", async () => {
    editButton("files").click();
    await settle();
    fields()[0]!.value = "renamed.txt";
    press("Enter", fields()[0]!);
    await settle();
    expect(patches()[0]).toEqual({
      path: "/api/files/aaaaaa-report.txt",
      method: "PATCH",
      body: JSON.stringify({ name: "renamed.txt", exact: true }),
    });
  });

  // the etag the read sent rides back, so a save over a newer write fails
  it("offers a small text file's body and saves it with PUT, if unchanged since", async () => {
    await mountWith({ ...LIST, files: [TEXT] }, (path, init) =>
      path === "/api/files/a.txt" && !init.method
        ? { headers: new Headers({ etag: '"e1"' }) }
        : undefined,
    );
    editButton("files").click();
    await settle();
    expect(textarea()!.value).toBe("stored body\n");
    textarea()!.value = "new body";
    modalAction("save").click();
    await settle();
    await settle();
    expect(calls.filter((c) => c.method === "PUT")).toEqual([
      {
        path: "/api/files/a.txt",
        method: "PUT",
        body: "new body",
        ifMatch: '"e1"',
      },
    ]);
    expect(patches()).toEqual([]);
  });

  it("keeps the modal open with the api's error when the file changed since", async () => {
    await mountWith({ ...LIST, files: [TEXT] }, (_path, init) =>
      init.method === "PUT"
        ? {
            ok: false,
            status: 412,
            json: async () => ({ error: "'a.txt' changed since it was read" }),
          }
        : undefined,
    );
    editButton("files").click();
    await settle();
    textarea()!.value = "new body";
    modalAction("save").click();
    await settle();
    expect((modal() as HTMLElement).hidden).toBe(false);
    expect(status().textContent).toBe("'a.txt' changed since it was read");
  });

  it("saves the body before the rename", async () => {
    await mountWith({ ...LIST, files: [TEXT] });
    editButton("files").click();
    await settle();
    fields()[0]!.value = "b.txt";
    textarea()!.value = "new body";
    modalAction("save").click();
    await settle();
    await settle();
    expect(
      calls.filter((c) => c.method !== "GET").map((c) => c.method),
    ).toEqual(["PUT", "PATCH"]);
  });

  // the body already landed, so the list reloads and the modal does not resend it
  it("says the body was saved when only the rename fails", async () => {
    await mountWith({ ...LIST, files: [TEXT] }, (_path, init) =>
      init.method === "PATCH"
        ? { ok: false, status: 409, json: async () => ({ error: "taken" }) }
        : undefined,
    );
    editButton("files").click();
    await settle();
    fields()[0]!.value = "b.txt";
    textarea()!.value = "new body";
    modalAction("save").click();
    for (let i = 0; i < 5; i++) await settle();
    expect((modal() as HTMLElement).hidden).toBe(true);
    expect(status().textContent).toBe(
      "saved the body, but the rename failed: taken",
    );
    expect(calls.at(-1)).toMatchObject({ path: "/api/list", method: "GET" });
  });

  it("does not rewrite an untouched crlf body", async () => {
    await mountWith({ ...LIST, files: [TEXT] }, (path) =>
      path === "/api/files/a.txt"
        ? {
            arrayBuffer: async () =>
              new TextEncoder().encode("one\r\ntwo\r\n").buffer,
          }
        : undefined,
    );
    editButton("files").click();
    await settle();
    // what a browser's textarea holds after it normalises the line endings
    textarea()!.value = "one\ntwo\n";
    modalAction("save").click();
    await settle();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("offers no body for bytes that are not utf-8", async () => {
    await mountWith({ ...LIST, files: [TEXT] }, (path) =>
      path === "/api/files/a.txt"
        ? { arrayBuffer: async () => new Uint8Array([0xff, 0xfe]).buffer }
        : undefined,
    );
    editButton("files").click();
    await settle();
    expect(textarea()).toBeNull();
    expect(fields()).toHaveLength(1);
  });

  it("sends nothing when nothing changed", async () => {
    await mountWith({ ...LIST, files: [TEXT] });
    editButton("files").click();
    await settle();
    modalAction("save").click();
    await settle();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  // a text input strips the newline from its prefill, so the name it shows
  // differs from the stored one even when untouched
  it("sends no rename for an untouched name the input had to change", async () => {
    await mountWith({
      ...LIST,
      files: [{ ...LIST.files[0]!, name: "line\nbreak.txt" }],
    });
    editButton("files").click();
    await settle();
    expect(fields()[0]!.value).toBe("linebreak.txt");
    modalAction("save").click();
    await settle();
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});

describe("the delete prompt", () => {
  it("asks in the modal rather than the browser", async () => {
    const native = vi.fn(() => true);
    globalThis.confirm = native;

    deleteButton("links").click();
    await settle();

    expect(native).not.toHaveBeenCalled();
    expect(modal()!.hasAttribute("hidden")).toBe(false);
    expect(deletes()).toHaveLength(0);
  });

  // the same overlay as editing, minus the fields
  it("offers nothing to fill in", async () => {
    deleteButton("links").click();
    await settle();
    expect(fields()).toHaveLength(0);
    expect(document.querySelector(".modal h2")!.textContent).toBe(
      "delete /demo?",
    );
  });

  it("deletes once confirmed", async () => {
    deleteButton("links").click();
    await settle();
    modalAction("delete").click();
    await settle();

    expect(deletes().map((c) => c.path)).toEqual(["/api/links/demo"]);
    expect(modal()!.hasAttribute("hidden")).toBe(true);
  });

  it("deletes nothing when cancelled", async () => {
    deleteButton("links").click();
    await settle();
    modalAction("cancel").click();
    await settle();

    expect(deletes()).toHaveLength(0);
    expect(modal()!.hasAttribute("hidden")).toBe(true);
  });

  it("focuses cancel, so a stray enter deletes nothing", async () => {
    deleteButton("links").click();
    await settle();
    expect(document.activeElement).toBe(modalAction("cancel"));
  });

  // the deleted row's buttons are gone once the list refreshes
  describe("after a delete refreshes the list", () => {
    const link = (slug: string) => ({
      ...LIST.links[0]!,
      slug,
      short: `https://eriz.cc/${slug}`,
    });
    const rowDelete = (index: number) =>
      [
        ...document.querySelectorAll<HTMLButtonElement>(
          `#links li:nth-child(${index + 1}) button`,
        ),
      ].find((b) => b.textContent === "delete");

    // the listing drops each slug once its delete has been sent
    async function mountLinks(slugs: string[]) {
      let left = slugs;
      await mountWith({ ...LIST, links: slugs.map(link) }, (path, init) => {
        if (init.method === "DELETE") {
          left = left.filter((slug) => path !== `/api/links/${slug}`);
        }
        return path === "/api/list"
          ? { json: async () => ({ ...LIST, links: left.map(link) }) }
          : undefined;
      });
    }

    async function confirmDelete(index: number) {
      rowDelete(index)!.focus();
      rowDelete(index)!.click();
      await settle();
      modalAction("delete").click();
      await vi.waitFor(() =>
        expect((modal() as HTMLElement).hidden).toBe(true),
      );
    }

    it("moves focus to the row that took its place", async () => {
      await mountLinks(["a1", "b2", "c3"]);
      await confirmDelete(1);
      expect(document.activeElement).toBe(rowDelete(1));
      expect(document.activeElement!.closest("li")!.textContent).toContain(
        "/c3",
      );
    });

    it("moves focus to the new last row when the last one went", async () => {
      await mountLinks(["a1", "b2"]);
      await confirmDelete(1);
      expect(document.activeElement).toBe(rowDelete(0));
    });

    it("moves focus to the pill when no rows are left", async () => {
      await mountLinks(["a1"]);
      await confirmDelete(0);
      expect(document.activeElement).toBe(
        document.querySelector('.pill[data-kind="link"]'),
      );
    });
  });

  it("deletes nothing when dismissed with escape", async () => {
    deleteButton("links").click();
    await settle();
    press("Escape", document);
    await settle();

    expect(deletes()).toHaveLength(0);
    expect(modal()!.hasAttribute("hidden")).toBe(true);
  });
});

describe("hostile record values", () => {
  const HOSTILE = '<img src=x onerror="alert(1)">';

  beforeEach(() =>
    mountWith({
      ...emptyList(),
      links: [{ slug: "a?b#c%d", url: HOSTILE, created: null }],
      files: [
        {
          name: HOSTILE,
          url: "https://f.eriz.cc/x",
          size: 1,
          created: null,
          expires: null,
        },
      ],
    }),
  );

  it("renders them as text, never as markup", () => {
    expect(document.querySelector("img")).toBeNull();
    expect(document.getElementById("links")!.textContent).toContain(HOSTILE);
    expect(document.getElementById("files")!.textContent).toContain(HOSTILE);
  });

  it("encodes a slug into the paths it edits and deletes", async () => {
    deleteButton("links").click();
    modalAction("delete").click();
    await settle();
    expect(deletes()[0]!.path).toBe("/api/links/a%3Fb%23c%25d");
  });
});

describe("api failures the page has to explain", () => {
  const submit = (id: string) =>
    document
      .getElementById(id)!
      .dispatchEvent(new Event("submit", { cancelable: true }));

  // following the redirect would only surface as "Failed to fetch"
  it("reports an expired access session", async () => {
    await mountWith(LIST, (path) =>
      path === "/api/list"
        ? { type: "opaqueredirect", status: 0, ok: false }
        : undefined,
    );
    expect(status().textContent).toBe("session expired: reload the page");
  });

  it("says so when a paste is only whitespace", async () => {
    (document.getElementById("paste-body") as HTMLTextAreaElement).value =
      "  \n";
    submit("paste-form");
    await settle();
    expect(status().textContent).toBe("paste is empty");
    expect(calls.some((c) => c.path.startsWith("/api/files"))).toBe(false);
  });
});
