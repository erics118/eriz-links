# Edit support for links and files

Renaming and retargeting existing records, so a mistake does not require
delete-then-recreate (which changes the URL and loses the old one).

## Status (shipped, then changed)

Snippets and `eriz mv p/<id>` were later removed (156ea3b). Replacing a file's contents, rejected
below, later shipped as `PUT /api/files/<name>`.

This is the design as written. The shipped code differs:

- Routing moved to Hono (`docs/hono-migration.md`). There is no `writable` set,
  and each `/api` route answers `405` with its own `Allow` value
  (`src/api.ts`), not one shared `GET, HEAD, POST, PATCH, DELETE`.
- File rename does a `get` and then a conditional `put` with
  `etagDoesNotMatch: "*"`, not a `head` collision check first. It returns
  `url: https://f.eriz.cc/<name>`, the file origin, not `<origin>/f/<name>`.
- Snippets are editable too: `PATCH /api/snippets/<id>` with
  `{ id?, name?, body? }`, where `name: null` clears the name, and
  `eriz mv p/<id> p/<new-id>`.
- Link edit validates `newSlug` with `slugError()` and `newUrl` with
  `linkUrlError()` (which also caps its size) only when each differs from the
  stored value, so a record stored before a rule can still be edited.
- The admin edit modal sends only the fields that changed, not every field.

## Scope

In:

- Change a link's target url, keeping the slug.
- Change a link's slug (a move: the old slug stops resolving).
- Change a file's name (a move: the old name stops resolving).

Out:

- Replacing a file's contents. Explicitly rejected: a re-upload under the same
  key is not supported. Delete and upload instead.
- Aliases. A rename is a move, not a copy; nothing keeps the old name alive.
- Bulk or batch edits.

## Verb

`PATCH`, on the existing per-record paths:

```
PATCH /api/links/<slug>   { slug?, url? }   -> 200 { slug, url }
PATCH /api/files/<name>   { name }          -> 200 { name, url }
```

`PATCH` over `POST` because the body is a partial update of an existing
resource, which `POST` to a specific resource path does not convey.

`PATCH` does not reduce the underlying work. KV and R2 have no rename, so a
name change is always a write under the new key plus a delete of the old one.
It is one HTTP call either way; the verb is about semantics only.

## Prerequisite: make the csrf check fail closed

`crossSite()` in `src/api.ts` currently allowlists the verbs it knows:

```ts
if (request.method !== "POST" && request.method !== "DELETE") return false;
```

Any verb added later is silently exempt from the origin check. Invert it so
only the safe methods opt out:

```ts
if (request.method === "GET" || request.method === "HEAD") return false;
```

Behaviour is unchanged today, because the router guard means only `POST` and
`DELETE` reach `handleApi`. Land this as its own commit before adding `PATCH`,
so the new verb is covered by construction rather than by remembering.

## Router changes

`src/index.ts`:

- add `PATCH` to the `writable` set for `/api/` paths
- the api `Allow` header becomes `GET, HEAD, POST, PATCH, DELETE`

Non-api paths stay `GET, HEAD`. `PUT` remains unsupported.

## Link edit

`PATCH /api/links/<slug>` with `{ slug?, url? }`. Both optional; send either or
both. Omitted fields keep their current value.

0. Body must be json and an object -> `400 body must be json`. A present `slug`
   or `url` that is not a string -> `400`, mirroring create. `undefined` means
   "leave alone"; `null` is a type error, not a clear.
1. Read the current record. Absent -> `404 no such link: <slug>`.
2. `newSlug = body.slug ?? oldSlug`, `newUrl = body.url ?? currentUrl`.
3. Validate `newSlug` with the existing `slugError()` (empty, `/`, reserved,
   not url-safe) -> `400`.
4. Validate `newUrl` with the existing `validTarget()` -> `400 url must be an
http(s) url`.
5. If `newSlug !== oldSlug` and `newSlug` already exists -> `409 slug '<x>'
already exists`. No force override.
6. `put(newSlug, newUrl, { metadata: { url: newUrl } })`, mirroring create so
   the listing keeps reading targets from metadata.
7. If `newSlug !== oldSlug`, `delete(oldSlug)`.
8. `200 { slug: newSlug, url: newUrl }`.

Renaming to the same slug is a no-op write, not a `409`. A body with neither
field is a `400`, not a silent success.

Write before delete, so an interrupted rename leaves the link reachable under
both names rather than under neither.

## File rename

`PATCH /api/files/<name>` with `{ name }`. The new name is taken verbatim: it
becomes the R2 key exactly as given.

The admin page and cli pre-fill the field with the current full name, including
the random token (`x7Kq2p-notes.txt`). The token therefore survives a rename by
default because it is already in the field, and can be edited or removed
deliberately. No `?exact` equivalent is needed.

1. Validate: non-empty, no `/` -> `400 invalid file name`, matching upload.
2. `head(newName)`. Present and different from the old -> `409 '<x>' already
exists`. Checked before reading the old object, so no body is streamed on a
   collision.
3. `get(oldName)`. Absent -> `404 no such file: <name>`.
4. `put(newName, object.body, { httpMetadata: { contentType:
contentType(newName) } })`. The body is streamed, not buffered, so a rename
   does not pull the object into worker memory. Content type is recomputed from
   the new extension, matching upload behaviour.
5. `delete(oldName)`.
6. `200 { name: newName, url: <origin>/f/<encoded newName> }`.

Renaming to the same name returns `200` without writing.

To verify against workerd rather than assume: that `put(key, object.body)`
accepts an R2 body stream, and that the resulting object serves the recomputed
content type.

## Admin page

An `edit` button per row, alongside `copy` and `delete`, built through the
existing shared `row()` function.

Opens a custom `<dialog>` built in js by `openEdit(title, fields)`, with one
input per field, pre-filled. It resolves to every value at once, or null if
dismissed.

Not `prompt()`: that can only ask for one value at a time, so editing a link's
slug and target meant two sequential dialogs with no view of both together.

Built without a `<form>`, because the page's CSP sets `form-action 'none'`.
Enter is bound on the inputs by hand rather than relying on implicit
submission.

- link row: one dialog with slug and url.
- file row: one dialog with the full current name, token included.

On success, `setStatus` and reload the list, matching the delete path.

## CLI

Two new commands:

```
eriz mv <slug> <new-slug>
eriz mv f/<name> f/<new-name>
eriz url <slug> <new-url>
```

`mv` renames. The `f/` prefix selects files, exactly as `rm` already does, and
is required on both sides so a typo cannot turn a link rename into a file
rename. The shared prefix handling is factored into `record_path`.

`url` retargets a link. This exists because the only prior way to change a
target from the cli was `eriz link <url> <slug> --force`, which is a
create-with-force rather than an edit and is not something anyone would guess.

`--force` is not offered on either, matching the api's `409`.

## Tests

Worker, in `test/api.test.ts`:

- url edit lands in both the stored value and the metadata mirror
- slug rename: new slug resolves, old slug no longer resolves
- rename is a move, not a copy: the old key is gone from `/api/list`
- `409` on a slug collision, and both records are left intact
- `409` on a file-name collision, and the original bytes are untouched
- `404` patching a link or file that does not exist
- `400` for a reserved slug, a slug with `/`, a non-url-safe slug, a
  non-http(s) url, a file name with `/`, and an empty body
- rename to the same name returns `200` and changes nothing
- file rename preserves bytes and sets content type from the new extension
- cross-origin `PATCH` to both routes is rejected, pinning the fail-closed
  `crossSite()`
- the unsupported-method test keeps using `PUT`, with its `Allow` assertion
  updated to `GET, HEAD, POST, PATCH, DELETE`

CLI: exercised against the local stub as with the other commands, covering
`mv` arg validation (wrong arity, unknown flag) and the `f/` split.

## Commit order

1. `crossSite()` fail-closed, no behaviour change
2. `PATCH` in the router method guard and `Allow`
3. link edit endpoint plus tests
4. file rename endpoint plus tests
5. admin page edit buttons
6. cli `mv`
