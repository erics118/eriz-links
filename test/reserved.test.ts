import { describe, it, expect } from "vitest";
import { app } from "../src/index";
import { slugError } from "../src/shared/validate";

// the router resolves an unknown slug straight from kv with no read-side guard,
// so a static top-level route must be unwritable as a slug or it would shadow a
// live link. this fails if a route is added without reserving its name.
describe("reserved-route invariant", () => {
  const prefixes = new Set<string>();
  for (const route of app.routes) {
    const segment = route.path.split("/")[1] ?? "";
    // static first segments only; params and wildcards are not slug-shaped
    if (segment && !segment.startsWith(":") && segment !== "*") {
      prefixes.add(segment);
    }
  }

  it("registers the known top-level prefixes", () => {
    expect(prefixes.has("api")).toBe(true);
    expect(prefixes.has("admin")).toBe(true);
  });

  it("reserves every multi-character static top-level route as a slug", () => {
    for (const prefix of prefixes) {
      if (prefix.length > 1) {
        expect(slugError(prefix)).not.toBeNull();
      }
    }
  });
});
