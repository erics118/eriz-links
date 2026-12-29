import { isExpired } from "./files";

export function metadataString(
  metadata: Record<string, unknown> | null | undefined,
  field: string,
): string | null {
  const value = metadata?.[field];
  return typeof value === "string" ? value : null;
}

export type StoredLink = {
  name: string;
  url: string | null;
  created: string | null;
  expires: string | null;
};

// a link mirrors its target and times into kv metadata on write
// so listing is one list call instead of a get per key
// each field is guarded: a key written straight to kv could carry any metadata
export async function listLinks(kv: KVNamespace): Promise<StoredLink[]> {
  const links: StoredLink[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list<Record<string, unknown>>(
      cursor ? { cursor } : {},
    );
    for (const key of page.keys) {
      links.push({
        name: key.name,
        url: metadataString(key.metadata, "url"),
        created: metadataString(key.metadata, "created"),
        expires: metadataString(key.metadata, "expires"),
      });
    }
    if (page.list_complete) return links;
    cursor = page.cursor;
  }
}

// kv deletes an expired key on its own, but not always by the second
export async function listLiveLinks(
  kv: KVNamespace,
  now = Date.now(),
): Promise<StoredLink[]> {
  return (await listLinks(kv)).filter((link) => !isExpired(link.expires, now));
}
