#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { CliError, failure } from "./client.ts";
import { main, type Io } from "./commands.ts";

// through the shell, so an editor set with arguments, like 'code --wait', still works
function edit(path: string): void {
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  const quoted = `'${path.replaceAll("'", "'\\''")}'`;
  const result = spawnSync(`${editor} ${quoted}`, {
    shell: true,
    stdio: "inherit",
  });
  if (result.signal !== null) {
    throw new CliError(`${editor} was stopped by ${result.signal}`);
  }
  if (result.status !== 0) {
    throw new CliError(`${editor} exited with status ${result.status}`);
  }
}

// once, so a second ctrl-c exits at once
function trap(onInterrupt: () => void): () => void {
  process.once("SIGINT", onInterrupt);
  return () => void process.off("SIGINT", onInterrupt);
}

const io: Io = {
  fetch: globalThis.fetch,
  env: process.env,
  out: async (chunk) => {
    if (!process.stdout.write(chunk)) await once(process.stdout, "drain");
  },
  err: (text) => void process.stderr.write(text),
  stdin: () => buffer(process.stdin),
  edit,
  trap,
};

main(io, process.argv.slice(2)).catch((error: unknown) => {
  const reported = failure(error);
  process.stderr.write(`error: ${reported.message}\n`);
  process.exitCode = reported.exitCode;
});
