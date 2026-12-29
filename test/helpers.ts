// env comes from cloudflare:workers since the cloudflare:test export is deprecated
// its type Cloudflare.Env is wrangler-generated from the wrangler.jsonc bindings
// so those bindings need no separate declaration here
import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker from "../src/index";
import { listAllFiles } from "../src/store/files";
import { listLinks } from "../src/store/links";

export async function get(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(url, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

// a browser navigation, which is what gets a rendered page on the file host
export function browse(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("accept", "text/html,application/xhtml+xml,*/*;q=0.8");
  return get(url, { ...init, headers });
}

// this pool has no isolatedStorage, so KV and R2 persist across tests in a file
// each test must wipe or reused fixture names collide
// paginated through the api list helpers so cursor handling lives in one place
export async function resetStorage(): Promise<void> {
  const [links, files] = await Promise.all([
    listLinks(env.LINKS),
    listAllFiles(env.FILES),
  ]);
  await Promise.all([
    // kv has no batch delete, and these counts are small
    ...links.map((link) => env.LINKS.delete(link.name)),
    // r2 batches deletes, capped at 1000 keys a call
    // one test leaves 1001 objects behind, so batching keeps cleanup fast
    ...chunk(
      files.map((file) => file.name),
      1000,
    ).map((keys) => env.FILES.delete(keys)),
  ]);
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    batches.push(items.slice(i, i + size));
  }
  return batches;
}

export { env };
