import type { FileRecord, LinkRecord, ListResponse } from "../shared/api-types";
import { fileUrl } from "../host/files";
import { MAX_UPLOAD_BYTES, MAX_VIEW_BYTES, PART_BYTES } from "../shared/limits";
import { listLiveFiles } from "../store/files";
import { listLiveLinks } from "../store/links";
import { json } from "./http";
import { linkUrl } from "./links";

// newest first
// iso strings compare lexicographically, so no date parsing
// a record with no created value sorts to the end
function byCreated(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b > a ? 1 : -1;
}

export async function handleList(
  env: Cloudflare.Env,
  email: string,
  origin: string,
): Promise<Response> {
  const [entries, stored] = await Promise.all([
    listLiveLinks(env.LINKS),
    listLiveFiles(env.FILES),
  ]);

  // multi-segment keys are unreachable as links, so they are not shown
  const links: LinkRecord[] = entries
    .filter((e) => !e.name.includes("/"))
    .flatMap((e) =>
      e.url
        ? [
            {
              slug: e.name,
              url: e.url,
              short: linkUrl(origin, e.name),
              created: e.created,
              expires: e.expires,
            },
          ]
        : [],
    )
    .sort(
      (a, b) => byCreated(a.created, b.created) || a.slug.localeCompare(b.slug),
    );

  // name is the tiebreak so records sharing a timestamp keep a stable order
  const files: FileRecord[] = stored
    .map((file) => ({ ...file, url: fileUrl(file.name) }))
    .sort(
      (a, b) => byCreated(a.created, b.created) || a.name.localeCompare(b.name),
    );

  // the caps come from here, so the admin page and the cli read the enforced values
  const body: ListResponse = {
    email,
    links,
    files,
    maxUploadBytes: MAX_UPLOAD_BYTES,
    partBytes: PART_BYTES,
    maxViewBytes: MAX_VIEW_BYTES,
  };
  return json(body);
}
