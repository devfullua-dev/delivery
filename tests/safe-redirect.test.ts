import { describe, expect, it } from "vitest";
import { safeNextPath } from "@/lib/safe-redirect";

/** Regression #3: /login?next=/\evil.example must never leave the site. */
describe("safeNextPath", () => {
  it.each([
    "/\\evil.example",
    "/\\\\evil.example",
    "\\\\evil.example",
    "//evil.example",
    "///evil.example",
    "/%5Cevil.example",
    "/%2F%2Fevil.example",
    "%2F%2Fevil.example",
    "https://evil.example",
    "http:evil.example",
    "javascript:alert(1)",
    "/javascript:alert(1)",
    "/\tevil.example",
    "/\n/evil.example",
    "evil.example",
    "",
    "/%E0%A4%A",
  ])("rejects %j", (v) => {
    expect(safeNextPath(v)).toBe("/");
    expect(safeNextPath(v, "/courier")).toBe("/courier");
  });

  it.each([
    ["/", "/"],
    ["/orders/100500", "/orders/100500"],
    ["/support?q=100500#top", "/support?q=100500#top"],
    ["/r/borsch-1?x=a/b", "/r/borsch-1?x=a/b"],
  ])("keeps same-site path %j", (v, want) => {
    expect(safeNextPath(v)).toBe(want);
  });

  // URL normalisation turns these into "//evil.example" (another host) — the RESULT must be checked.
  it.each(["/..//evil.example", "/a/..//evil.example", "/./%2e%2e//evil.example", "/%2e%2e//evil.example", "/.//evil.example", "/a/b/../..//evil", "/..%2f%2fevil.example", "/..%2F%2Fevil.example", "/..%5C%5Cevil"])(
    "does not let dot segments produce a protocol-relative path: %j",
    (v) => {
      const r = safeNextPath(v);
      expect(r).toBe("/");
      expect(new URL(r, "https://shop.test").host).toBe("shop.test");
    },
  );

  it("still resolves harmless dot segments", () => {
    expect(safeNextPath("/a/../orders")).toBe("/orders");
  });

  it("rejects non-strings", () => {
    expect(safeNextPath(undefined)).toBe("/");
    expect(safeNextPath(["/orders"])).toBe("/");
  });
});
