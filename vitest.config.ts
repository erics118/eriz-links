import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "worker",
          // scoped to this dir so the flake-input copies under .direnv never run
          include: ["test/**/*.test.ts"],
          exclude: ["test/admin/**", "test/viewer/**", "test/cli/**"],
        },
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              kvNamespaces: ["LINKS"],
              r2Buckets: ["FILES"],
              // override the real access app config so tests never touch the
              // live jwks endpoint
              // test/api.test.ts stubs fetch for this url
              bindings: {
                ACCESS_JWKS_URL: "https://access.test/cdn-cgi/access/certs",
                ACCESS_ISSUER: "https://access.test",
                ACCESS_AUD: "test-audience",
                // pinned too, so a local .dev.vars cannot change what the csrf
                // tests are asserting against
                ALLOWED_ORIGIN: "https://eriz.cc",
              },
            },
          }),
        ],
      },
      {
        // admin page and text viewer need a dom, which the workerd pool lacks
        test: {
          name: "dom",
          include: ["test/admin/**/*.test.ts", "test/viewer/**/*.test.ts"],
          environment: "jsdom",
        },
      },
      {
        // the cli runs on node, so its tests do too
        // a fixed zone, so the local times ls prints are the same on every machine
        test: {
          name: "cli",
          include: ["test/cli/**/*.test.ts"],
          environment: "node",
          env: { TZ: "UTC" },
        },
      },
    ],
  },
});
