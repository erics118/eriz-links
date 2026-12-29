(function () {
  const statusEl = document.getElementById("status");

  let statusTimer;

  function setStatus(message, isError) {
    statusEl.textContent = message;
    statusEl.className = isError ? "status error" : "status";
    clearTimeout(statusTimer);
    // only a success clears itself; an error stays until the next action replaces it
    if (message && !isError) {
      statusTimer = setTimeout(() => {
        statusEl.textContent = "";
      }, 4000);
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, className, onClick) {
    const b = el("button", className, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  }

  // every request the page makes
  async function send(path, init) {
    // access answers an expired session with a redirect to its login page
    // followed, csp and cors would block it and leave only "Failed to fetch"
    const response = await fetch(path, { ...init, redirect: "manual" });
    if (response.type === "opaqueredirect") {
      throw new Error("session expired: reload the page");
    }
    return response;
  }

  async function api(path, init) {
    const response = await send(path, init);
    if (response.status === 204) return null;
    let body;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) {
      throw new Error(body?.error || `request failed: ${response.status}`);
    }
    return body;
  }

  async function copy(text) {
    // no clipboard over plain http, so fall back to showing the url to select
    if (!navigator.clipboard) {
      setStatus(text, false);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setStatus(`copied ${text}`, false);
    } catch {
      setStatus("could not copy", true);
    }
  }

  // a modal that collects several values at once, unlike the one-value browser prompt
  // the confirming action runs while it is open, so a failed request keeps it open
  let editOverlay = null;
  let editBox = null;
  let editResolve = null;
  // the element focus returns to on close, the in-flight flag, the backdrop
  // press origin, and the page nodes made inert while open
  let editOpener = null;
  let editStandIn = null;
  let editBusy = false;
  let downTarget = null;
  let pageInert = [];

  function onEditKeydown(event) {
    // dismissal keys are dead while a request is in flight
    if (editBusy) return;
    if (event.key === "Escape") settleEdit();
    else if (event.key === "Tab") trapTab(event);
  }

  // tab and shift-tab cycle within the box rather than escaping to the page
  function trapTab(event) {
    const items = [
      ...editBox.querySelectorAll("button, input, textarea"),
    ].filter((node) => !node.disabled);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !editBox.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (
      !event.shiftKey &&
      (active === last || !editBox.contains(active))
    ) {
      event.preventDefault();
      first.focus();
    }
  }

  // the rest of the page is inert while the modal is open, save for the status
  // region, which must stay announceable for an error raised from inside it
  function setPageInert(on) {
    if (on) {
      pageInert = [...document.body.children].filter(
        (child) => child !== editOverlay && child.id !== "status",
      );
      for (const child of pageInert) child.setAttribute("inert", "");
    } else {
      for (const child of pageInert) child.removeAttribute("inert");
      pageInert = [];
    }
  }

  function settleEdit() {
    if (!editResolve) return;
    const resolve = editResolve;
    editResolve = null;
    editBusy = false;
    editOverlay.hidden = true;
    setPageInert(false);
    document.removeEventListener("keydown", onEditKeydown);
    // the opener survives a cancel or escape; a save re-renders its row away first
    if (editOpener?.isConnected) editOpener.focus();
    else editStandIn?.()?.focus();
    editOpener = null;
    editStandIn = null;
    resolve();
  }

  // what takes focus when a refresh removes the opener: the same button in the
  // row now at its place, the row's first control, or else the shown pill
  function standInFor(opener) {
    const item = opener?.closest?.("li");
    const list = item?.parentElement;
    if (!list) return null;
    const index = [...list.children].indexOf(item);
    const label = opener.textContent;
    return () => {
      const rows = [...list.children];
      const row = rows[Math.min(index, rows.length - 1)];
      const buttons = [...(row?.querySelectorAll("button") ?? [])];
      return (
        buttons.find((b) => b.textContent === label) ??
        buttons[0] ??
        document.querySelector('.pill[aria-pressed="true"]')
      );
    };
  }

  // `action` is the confirming button, `onSubmit` the async work it runs. a
  // rejection from onSubmit keeps the modal open with the error; its absence
  // makes confirm a plain close, which backs the fields-less delete prompt.
  function openEdit(
    title,
    fields,
    { action = { label: "save", style: "primary" }, onSubmit } = {},
  ) {
    // a live resolver means one is already open, so a second click cannot stack another
    if (editResolve) return Promise.resolve();

    // created once and reused, box contents rebuilt per open
    // a plain overlay not <dialog>, shown and hidden by the hidden attribute alone
    // dialog close() and remove() left it painted in firefox
    if (!editOverlay) {
      editOverlay = el("div", "modal");
      editOverlay.hidden = true;
      editBox = el("div", "modal-box");
      editBox.setAttribute("role", "dialog");
      editBox.setAttribute("aria-modal", "true");
      editOverlay.appendChild(editBox);
      // dismiss only when a press both starts and ends on the backdrop, so a
      // drag-select released outside a field does not discard the edit
      editOverlay.addEventListener("mousedown", (event) => {
        downTarget = event.target;
      });
      editOverlay.addEventListener("click", (event) => {
        if (
          !editBusy &&
          event.target === editOverlay &&
          downTarget === editOverlay
        )
          settleEdit();
      });
      document.body.appendChild(editOverlay);
    }

    editBox.textContent = "";
    const heading = el("h2", "", title);
    heading.id = "modal-title";
    editBox.setAttribute("aria-labelledby", heading.id);
    editBox.appendChild(heading);

    const inputs = fields.map((field) => {
      const label = el("label", "field");
      label.appendChild(el("span", "", field.label));
      // a file body needs room
      // everything else is a single line
      const input = el(field.multiline ? "textarea" : "input");
      if (!field.multiline) input.type = "text";
      input.value = field.value;
      input.spellcheck = false;
      // firefox offers form history on a bare text input, and enter would pick
      // from that dropdown instead of reaching the keydown handler below
      input.autocomplete = "off";
      label.appendChild(input);
      editBox.appendChild(label);
      return input;
    });
    // onSubmit compares against these, not the prefill: a text input drops a newline
    const filled = inputs.map((input) => input.value);

    const actions = el("div", "actions");
    const cancelButton = button("cancel", "", () => settleEdit());
    const confirmButton = button(
      action.label,
      action.style,
      () => void submit(),
    );
    actions.append(cancelButton, confirmButton);
    editBox.appendChild(actions);

    // disable both controls while onSubmit runs, so a rapid second enter cannot
    // fire a duplicate request
    async function submit() {
      if (editBusy) return;
      const values = inputs.map((input) => input.value);
      if (!onSubmit) {
        settleEdit();
        return;
      }
      editBusy = true;
      confirmButton.disabled = true;
      cancelButton.disabled = true;
      try {
        await onSubmit(values, filled);
        settleEdit();
      } catch (err) {
        setStatus(err.message, true);
        editBusy = false;
        confirmButton.disabled = false;
        cancelButton.disabled = false;
      }
    }

    // no <form> (csp form-action is 'none'), so enter is wired by hand here
    // an ime commit also emits enter, which must not submit mid-composition
    for (const input of inputs) {
      input.addEventListener("keydown", (event) => {
        if (
          event.key === "Enter" &&
          !event.isComposing &&
          input.tagName !== "TEXTAREA"
        )
          void submit();
      });
    }

    return new Promise((resolve) => {
      editResolve = resolve;
      editOpener = document.activeElement;
      editStandIn = standInFor(editOpener);
      editOverlay.hidden = false;
      setPageInert(true);
      document.addEventListener("keydown", onEditKeydown);
      // with no fields there is nothing to type into, so focus cancel instead:
      // that keeps focus inside the overlay, and a stray enter deletes nothing
      if (inputs.length) {
        inputs[0].focus();
        inputs[0].select();
      } else {
        cancelButton.focus();
      }
    });
  }

  function created(iso) {
    if (!iso) return "";
    const at = new Date(iso);
    // a malformed iso yields an invalid date, which would render as NaN parts
    if (Number.isNaN(at.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  }

  // decimal units, matching the upload cap the api reports
  function size(bytes) {
    if (typeof bytes !== "number") return "";
    if (bytes < 1000) return `${bytes} B`;
    if (bytes < 1000 * 1000) return `${Math.round(bytes / 1000)} KB`;
    return `${Math.round(bytes / (1000 * 1000))} MB`;
  }

  function jsonInit(method, body) {
    return {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
  }

  const filePath = (name) => `/api/files/${encodeURIComponent(name)}`;

  // a single-line field's new value, trimmed, or undefined while it holds its prefill
  // compared before trimming, so stray whitespace in a stored value is left alone
  function edited(value, was) {
    if (value === was) return undefined;
    const trimmed = value.trim();
    return trimmed === was ? undefined : trimmed;
  }

  // runs a change and refreshes on success; rejects so the calling modal can
  // keep the error visible rather than closing
  async function mutate(work, done) {
    await work();
    setStatus(done, false);
    await load();
  }

  // link and file rows differ only in these fields
  // `url` is what the name opens and copy copies, `extra` adds row buttons
  function row({
    label,
    url,
    target,
    at,
    expires,
    onDelete,
    edit,
    extra = [],
  }) {
    const item = el("li");
    const a = el("a", "name", label);
    a.setAttribute("href", url);

    const when = expires
      ? `${created(at)}, expires ${created(expires)}`
      : created(at);
    const meta = el("div", "meta");
    meta.append(
      el("span", "created", when),
      button("copy", "", () => void copy(url)),
      ...extra,
      button("edit", "", () => void edit()),
      button(
        "delete",
        "danger",
        () =>
          void openEdit(`delete ${label}?`, [], {
            action: { label: "delete", style: "danger" },
            onSubmit: onDelete,
          }),
      ),
    );
    const targetEl = el("span", "target", target);
    if (target) targetEl.title = target;

    item.append(a, targetEl, meta);
    return item;
  }

  function linkRow(link) {
    const path = `/api/links/${encodeURIComponent(link.slug)}`;
    return row({
      label: `/${link.slug}`,
      url: link.short,
      target: link.url,
      at: link.created,
      expires: link.expires,
      onDelete: () =>
        mutate(() => api(path, { method: "DELETE" }), `deleted ${link.slug}`),
      // pre-filled, so leaving a field untouched keeps its current value
      edit: () =>
        openEdit(
          `edit /${link.slug}`,
          [
            { label: "slug", value: link.slug },
            { label: "url", value: link.url },
          ],
          {
            // only changed fields are sent: the prefill comes from an eventually
            // consistent listing, so resending it could revert a newer edit
            onSubmit: ([slugValue, urlValue], [slugWas, urlWas]) => {
              const patch = {};
              const slug = edited(slugValue, slugWas);
              const url = edited(urlValue, urlWas);
              if (slug !== undefined) patch.slug = slug;
              if (url !== undefined) patch.url = url;
              if (!Object.keys(patch).length) return;
              return mutate(
                () => api(path, jsonInit("PATCH", patch)),
                `updated ${link.slug}`,
              );
            },
          },
        ),
    });
  }

  // the file's text, null when its bytes are not utf-8, and the etag a save sends back
  async function readText(path) {
    const response = await send(path);
    if (!response.ok) throw new Error(`could not load ${path}`);
    const etag = response.headers.get("etag");
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        await response.arrayBuffer(),
      );
      return { text, etag };
    } catch {
      return { text: null, etag };
    }
  }

  // a picker opened on demand, so replace needs no form of its own
  function pickFile() {
    return new Promise((resolve) => {
      const input = el("input");
      input.type = "file";
      input.addEventListener("change", () => resolve(input.files?.[0] ?? null));
      input.click();
    });
  }

  // one file, in one request or, over the api's cap, in parts
  async function upload(
    name,
    blob,
    { exact = false, ttl = "", replace = false },
  ) {
    const query = new URLSearchParams({ name });
    if (exact) query.set("exact", "1");
    if (ttl) query.set("ttl", ttl);
    if (maxUploadBytes === null || blob.size <= maxUploadBytes) {
      if (replace) return api(filePath(name), { method: "PUT", body: blob });
      return api(`/api/files?${query}`, { method: "POST", body: blob });
    }
    if (replace) query.set("replace", "1");
    const started = await api(`/api/uploads?${query}`, { method: "POST" });
    const base = `/api/uploads/${encodeURIComponent(started.uploadId)}`;
    const key = new URLSearchParams({ name: started.name });
    // complete takes back the replaced file's etag, so a write in between aborts it
    const complete = new URLSearchParams(key);
    if (started.etag) complete.set("etag", started.etag);
    const total = Math.ceil(blob.size / partBytes);
    try {
      const parts = [];
      for (let at = 0; at < blob.size; at += partBytes) {
        const n = parts.length + 1;
        setStatus(`uploading ${name}: part ${n} of ${total}`, false);
        parts.push(
          await api(`${base}/${n}?${key}`, {
            method: "PUT",
            body: blob.slice(at, at + partBytes),
          }),
        );
      }
      return await api(
        `${base}/complete?${complete}`,
        jsonInit("POST", { parts }),
      );
    } catch (err) {
      // an unfinished upload holds its parts until it is aborted
      await api(`${base}?${key}`, { method: "DELETE" }).catch(() => {});
      throw err;
    }
  }

  async function replaceFile(file) {
    const picked = await pickFile();
    if (!picked) return;
    try {
      await upload(file.name, picked, { replace: true });
      setStatus(`replaced ${file.name}`, false);
      await load();
    } catch (err) {
      setStatus(err.message, true);
    }
  }

  function fileRow(file) {
    const path = filePath(file.name);
    return row({
      label: file.name,
      url: file.url,
      target: size(file.size),
      at: file.created,
      expires: file.expires,
      onDelete: () =>
        mutate(() => api(path, { method: "DELETE" }), `deleted ${file.name}`),
      extra: [button("replace", "", () => void replaceFile(file))],
      // the full current name, token included, is the prefill, so the rename is exact
      // a small text file also gets its body, read only when editing
      async edit() {
        let read = { text: null, etag: null };
        if (maxViewBytes !== null && file.size <= maxViewBytes) {
          try {
            read = await readText(path);
          } catch (err) {
            setStatus(err.message, true);
            return;
          }
        }
        const fields = [{ label: "name", value: file.name }];
        if (read.text !== null) {
          fields.push({ label: "body", value: read.text, multiline: true });
        }
        return openEdit("edit file", fields, {
          onSubmit: async ([nameValue, bodyValue], [nameWas]) => {
            // the textarea turns \r\n into \n, so an untouched crlf body is not rewritten
            const bodyChanged =
              read.text !== null &&
              bodyValue !== read.text.replace(/\r\n?/g, "\n");
            const name = edited(nameValue, nameWas);
            if (!bodyChanged && name === undefined) return;
            if (bodyChanged) {
              // a write since the read fails this with 412
              const ifMatch = read.etag ? { "if-match": read.etag } : {};
              await api(path, {
                method: "PUT",
                headers: ifMatch,
                body: bodyValue,
              });
            }
            if (name !== undefined) {
              try {
                await api(path, jsonInit("PATCH", { name, exact: true }));
              } catch (err) {
                if (!bodyChanged) throw err;
                // the body landed, so the modal closes rather than offer to resend it
                setStatus(
                  `saved the body, but the rename failed: ${err.message}`,
                  true,
                );
                await load();
                return;
              }
            }
            setStatus(`updated ${name ?? file.name}`, false);
            await load();
          },
        });
      },
    });
  }

  function render(listEl, items, rowFor, emptyText) {
    listEl.textContent = "";
    if (!items.length) {
      listEl.appendChild(el("li", "empty", emptyText));
      return;
    }
    items.forEach((item) => listEl.appendChild(rowFor(item)));
  }

  // one pill's forms and list visible at a time
  // pill kind -> its create forms, its list id, its rows from /api/list, the row builder
  const KINDS = [
    ["link", ["link-form"], "links", (data) => data.links, linkRow],
    [
      "file",
      ["file-form", "paste-form"],
      "files",
      (data) => data.files,
      fileRow,
    ],
  ];
  const pills = () => document.querySelectorAll("#pills .pill");
  const KIND_NAMES = new Set(KINDS.map(([name]) => name));

  function selectKind(kind) {
    for (const [name, formIds] of KINDS) {
      for (const id of formIds) {
        document.getElementById(id).hidden = name !== kind;
      }
    }
    for (const section of document.querySelectorAll(".records")) {
      section.hidden = section.dataset.kind !== kind;
    }
    for (const pill of pills()) {
      pill.setAttribute("aria-pressed", String(pill.dataset.kind === kind));
    }
  }

  // the active pill lives in the url hash so a reload or shared link stays on the same tab
  // an unknown or empty hash falls back to link
  function kindFromHash() {
    const kind = location.hash.slice(1);
    return KIND_NAMES.has(kind) ? kind : "link";
  }

  for (const pill of pills()) {
    pill.addEventListener("click", () => {
      location.hash = pill.dataset.kind;
      selectKind(pill.dataset.kind);
    });
  }

  // covers back/forward and a hash edited or arrived-at directly
  window.addEventListener("hashchange", () => selectKind(kindFromHash()));
  selectKind(kindFromHash());

  // the expiry choices every create form offers, in seconds
  const EXPIRY = [
    ["", "never expires"],
    ["3600", "1 hour"],
    ["86400", "1 day"],
    ["604800", "7 days"],
    ["2592000", "30 days"],
  ];
  for (const select of document.querySelectorAll("select.expire")) {
    for (const [value, label] of EXPIRY) {
      const option = el("option", "", label);
      option.value = value;
      select.appendChild(option);
    }
  }

  // the api's own caps, learned from /api/list
  // null until the first load
  let maxUploadBytes = null;
  let partBytes = null;
  let maxViewBytes = null;

  async function load() {
    try {
      const data = await api("/api/list");
      maxUploadBytes = data.maxUploadBytes ?? null;
      partBytes = data.partBytes ?? null;
      maxViewBytes = data.maxViewBytes ?? null;
      document.getElementById("who").textContent = `signed in as ${data.email}`;
      // each pill shows its row count, each list its rows
      for (const [kind, , listId, rowsOf, rowFor] of KINDS) {
        const rows = rowsOf(data);
        document.querySelector(
          `.pill[data-kind="${kind}"] .count`,
        ).textContent = String(rows.length);
        render(document.getElementById(listId), rows, rowFor, `no ${listId}`);
      }
    } catch (err) {
      setStatus(err.message, true);
    }
  }

  // disable the submit button while the request is in flight, so a rapid second
  // enter cannot fire a duplicate post
  function submitForm(formId, run) {
    const form = document.getElementById(formId);
    const submit = form.querySelector('button[type="submit"]');
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        await run(form);
      } finally {
        submit.disabled = false;
      }
    });
  }

  submitForm("link-form", async (form) => {
    const url = document.getElementById("link-url").value.trim();
    const slug = document.getElementById("link-slug").value.trim();
    const ttl = document.getElementById("link-expire").value;
    const body = { url };
    if (slug) body.slug = slug;
    if (ttl) body.ttl = Number(ttl);
    try {
      const created = await api("/api/links", jsonInit("POST", body));
      setStatus(`added /${created.slug}`, false);
      form.reset();
      await load();
    } catch (err) {
      setStatus(err.message, true);
    }
  });

  submitForm("file-form", async (form) => {
    const file = document.getElementById("file-input").files?.[0];
    if (!file) return;
    const exact = document.getElementById("file-exact").checked;
    const ttl = document.getElementById("file-expire").value;
    try {
      const created = await upload(file.name, file, { exact, ttl });
      setStatus(`uploaded ${created.name}`, false);
      form.reset();
      await load();
    } catch (err) {
      setStatus(err.message, true);
    }
  });

  submitForm("paste-form", async (form) => {
    const body = document.getElementById("paste-body").value;
    if (!body.trim()) {
      setStatus("paste is empty", true);
      return;
    }
    const name = document.getElementById("paste-name").value.trim();
    const exact = document.getElementById("paste-exact").checked;
    const ttl = document.getElementById("paste-expire").value;
    try {
      const created = await upload(
        name || "paste.txt",
        new Blob([body], { type: "text/plain" }),
        { exact, ttl },
      );
      setStatus(`added ${created.name}`, false);
      form.reset();
      await load();
    } catch (err) {
      setStatus(err.message, true);
    }
  });

  void load();
})();
