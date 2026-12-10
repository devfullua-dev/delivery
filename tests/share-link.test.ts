import { describe, expect, it } from "vitest";
import { canonicalSearch, formatLl, parseLl } from "@/lib/share-location";

/** Regression #16: a link with a personal address keeps its filter for a friend. */
describe("shareable restaurant search link", () => {
  it("own address: the link carries the point (no street name)", () => {
    const q = new URLSearchParams("at=addr-7&q=борщ&cuisine=");
    const next = canonicalSearch(q, "addr-7", formatLl({ lat: 50.450123456, lng: 30.5234 }));
    expect(next).toBe(new URLSearchParams({ at: "addr-7", ll: "50.4495,30.5220", q: "борщ" }).toString());
    expect(next).not.toMatch(/вул|street/i);
  });

  it("the link names an area, not a house: ≈300 m cell, the same for the whole block", () => {
    const home = { lat: 50.40751, lng: 30.46836 };
    const [lat, lng] = formatLl(home).split(",").map(Number) as [number, number];
    const m = (dLat: number, dLng: number) => Math.hypot(dLat * 111_320, dLng * 111_320 * Math.cos((home.lat * Math.PI) / 180));
    expect(m(lat - home.lat, lng - home.lng)).toBeGreaterThan(0); // never the exact point...
    expect(m(lat - home.lat, lng - home.lng)).toBeLessThan(250); // ...but within the cell (zone filter stays meaningful)
    // neighbours in the same block get the same link value: it cannot single out a building
    expect(formatLl({ lat: 50.4069, lng: 30.4652 })).toBe(formatLl({ lat: 50.4085, lng: 30.4675 }));
    expect(formatLl(home)).toMatch(/^\d+\.\d{4},\d+\.\d{4}$/);
  });

  it("an exact point from an old link is replaced by its cell (no re-sharing of a home)", () => {
    const cell = formatLl(parseLl("50.40751,30.46836")!);
    expect(canonicalSearch(new URLSearchParams("at=addr-1&ll=50.40751,30.46836"), "addr-1", cell)).toBe(new URLSearchParams({ at: "addr-1", ll: cell }).toString());
    expect(formatLl(parseLl(cell)!)).toBe(cell); // snapping is idempotent => no redirect loop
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
