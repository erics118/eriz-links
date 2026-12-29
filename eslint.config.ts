import { defineConfig } from "eslint/config";
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier/flat";

const eslintConfig = defineConfig([
  {
    ignores: [
      ".direnv/**",
      ".wrangler/**",
      // tooling, personal notes and nested worktrees, never project source
      ".claude/**",
      ".eric/**",
      "worker-configuration.d.ts",
      // vendored highlight.js, kept byte-identical to upstream
      // scripts/verify-vendor.mjs enforces the recorded checksums
      "src/host/viewer/*.min.js",
    ],
  },

  js.configs.recommended,

  // the worker and its tests, type-aware against tsconfig.json. the dom tests
  // are excluded because they belong to tsconfig.admin.json, which projectService
  // would not find by name
  {
    files: ["src/**/*.ts", "test/**/*.ts", "*.ts"],
    ignores: ["test/admin/**", "test/viewer/**", "test/cli/**"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      // no tsconfigRootDir: it would need @types/node for import.meta.dirname
      // projectService already finds the tsconfig.json at the repo root
      parserOptions: {
        projectService: true,
      },
    },
    rules: {
      // _ctx marks the worker handler arg we deliberately ignore
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_" },
      ],
    },
  },

  // the cli and its tests, type-aware against their own tsconfig
  {
    files: ["cli/**/*.ts", "test/cli/**/*.ts"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      globals: globals.node,
      parserOptions: { project: "./tsconfig.cli.json" },
    },
  },

  {
    files: ["test/**/*.ts"],
    rules: {
      // the fetch stubs must be async to satisfy `typeof fetch`, even where the
      // body only throws or returns a Response
      "@typescript-eslint/require-await": "off",
    },
  },

  // the admin and viewer page scripts are inlined into their pages and run in
  // the browser
  {
    files: ["src/admin/app.js", "src/host/viewer/app.js"],
    languageOptions: { globals: globals.browser },
  },

  // their tests drive a jsdom document, so they need browser globals too
  // non-type-checked preset because they belong to tsconfig.admin.json, which projectService cannot find
  // it still supplies the typescript parser that js.configs.recommended alone does not
  {
    files: ["test/admin/**/*.ts", "test/viewer/**/*.ts"],
    extends: [tseslint.configs.recommended],
    languageOptions: { globals: globals.browser },
  },

  // node-side dev helper, not part of the worker bundle
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: globals.node },
  },

  prettier,
]);

export default eslintConfig;
