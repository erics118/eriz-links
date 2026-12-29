import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker from "../src/index";
import { env, resetStorage } from "./helpers";

beforeEach(resetStorage);

describe("the hourly cron", () => {
  it("deletes expired files and keeps the rest", async () => {
    await env.FILES.put("old.txt", "x", {
      customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
    });
    await env.FILES.put("keep.txt", "x");
    await sweep();
    expect(await env.FILES.head("old.txt")).toBeNull();
    expect(await env.FILES.head("keep.txt")).not.toBeNull();
  });

  it("logs the names it deleted, and nothing when there were none", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await env.FILES.put("old.txt", "x", {
        customMetadata: { expires: "2020-01-01T00:00:00.000Z" },
      });
      await sweep();
      await sweep();
      expect(
        logs.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown),
      ).toEqual([{ event: "expired_files_deleted", names: ["old.txt"] }]);
    } finally {
      logs.mockRestore();
    }
  });
});

async function sweep(): Promise<void> {
  const ctx = createExecutionContext();
  await worker.scheduled(
    createScheduledController({ cron: "0 * * * *" }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
}
