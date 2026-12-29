#!/usr/bin/env node
// checks the vendored highlight.js bundles against the upstream hashes below,
// the one record of them. update both when bumping the version.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const dir = new URL("../src/host/viewer/", import.meta.url);

const EXPECTED = {
  "highlight.min.js":
    "c4a399dd6f488bc97a3546e3476747b3e714c99c57b9473154c6fb8d259b9381",
  "highlight-ocaml.min.js":
    "e688c0a8a5ddeb0d6255307c046df3b719befb994a3f3b997b155d4b20d3ad36",
};

let ok = true;
for (const [name, expected] of Object.entries(EXPECTED)) {
  const bytes = await readFile(new URL(name, dir));
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual === expected) {
    console.log(`ok   ${name}`);
  } else {
    ok = false;
    console.error(`FAIL ${name}\n  expected ${expected}\n  actual   ${actual}`);
  }
}

if (!ok) {
  console.error(
    "\nvendored highlight.js hash mismatch. if the change is intended, update\n" +
      "EXPECTED in scripts/verify-vendor.mjs.",
  );
  process.exit(1);
}
