import { describe, expect, it } from "vitest";
import { canonicalSearch, formatLl, parseLl } from "@/lib/share-location";

/** Regression #16: a link with a personal address keeps its filter for a friend. */
describe("shareable restaurant search link", () => {
  it("own address: the link carries the point (no street name)", () => {
    const q = new URLSearchParams("at=addr-7&q=борщ&cuisine=");
    const next = canonicalSearch(q, "addr-7", formatLl({ lat: 50.450123456, lng: 30.5234 }));
    expect(next).toBe(new URLSearchParams({ at: "addr-7", ll: "50.45012,30.52340", q: "борщ" }).toString());
    expect(next).not.toMatch(/вул|street/i);
  });

  it("already canonical => no redirect (no loops)", () => {
    expect(canonicalSearch(new URLSearchParams("at=addr-7&ll=50.45012,30.52340&q=x"), "addr-7", "50.45012,30.52340")).toBeNull();
    expect(canonicalSearch(new URLSearchParams("at=lm-maidan"), "lm-maidan", null)).toBeNull();
  });

  it("switching to a district drops the old point; switching address replaces it", () => {
    expect(canonicalSearch(new URLSearchParams("at=lm-podil&ll=50.1,30.1"), "lm-podil", null)).toBe("at=lm-podil");
    expect(canonicalSearch(new URLSearchParams("at=addr-8&ll=50.1,30.1"), "addr-8", "50.2,30.2")).toBe("at=addr-8&ll=50.2%2C30.2");
  });

  it("only sane coordinates are accepted from a link", () => {
    expect(parseLl("50.45012,30.52340")).toEqual({ lat: 50.45012, lng: 30.5234 });
    for (const bad of ["", "abc", "91,30", "50.4,181", "50.4;30.5", "50.4,30.5,1", "1e3,2"]) expect(parseLl(bad)).toBeNull();
  });
});
