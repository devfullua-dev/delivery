import { describe, expect, it } from "vitest";
import { addAddress, listAddresses, MAX_ADDRESSES } from "@/lib/domain/addresses";
import { addressesForRestaurant } from "@/lib/domain/catalog";
import { createCustomer, R1, restaurantPos } from "./helpers";

describe("customer delivery addresses", () => {
  it("adds an address picked on the map and flags whether the restaurant delivers there", async () => {
    const c = await createCustomer();
    const pos = await restaurantPos(R1);
    const a = await addAddress(c.id, { label: "Робота", street: "вул. Хрещатик, 22", lat: pos.lat + 0.001, lng: pos.lng });
    expect(a.id).toBeGreaterThanOrEqual(1_000_000);
    expect((await listAddresses(c.id)).map((x) => x.id)).toContain(a.id);
    const far = await addAddress(c.id, { label: "Дача", street: "далеко, 1", lat: 50.395, lng: 30.645 });
    const flags = await addressesForRestaurant(c.id, R1);
    expect(flags.find((x) => x.id === a.id)?.in_zone).toBe(true);
    expect(flags.find((x) => x.id === far.id)?.in_zone).toBe(false);
  });

  it("rejects points outside the city, empty fields and more than the limit", async () => {
    const c = await createCustomer();
    await expect(addAddress(c.id, { label: "X", street: "вул. Десь, 1", lat: 48.0, lng: 30.5 })).rejects.toMatchObject({ status: 400 });
    await expect(addAddress(c.id, { label: "", street: "вул. Десь, 1", lat: 50.45, lng: 30.52 })).rejects.toMatchObject({ status: 400 });
    for (let i = (await listAddresses(c.id)).length; i < MAX_ADDRESSES; i++) await addAddress(c.id, { label: `A${i}`, street: `вул. Тестова, ${i}`, lat: 50.45, lng: 30.52 });
    await expect(addAddress(c.id, { label: "Зайва", street: "вул. Тестова, 99", lat: 50.45, lng: 30.52 })).rejects.toMatchObject({ code: "TOO_MANY_ADDRESSES" });
  });
});
