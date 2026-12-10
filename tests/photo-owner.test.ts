import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { applyCourierAction, mayStoreActionPhoto } from "@/lib/domain/courier";
import { acceptOffer, createOffers } from "@/lib/domain/dispatch";
import { createCustomer, placeOrder, restaurantPos, setCouriers, toSearching } from "./helpers";

/** Old item 20: a delivery photo is written to disk only after the order's owner is checked. */
describe("delivery photo ownership is checked before the file is stored", () => {
  it("own order: yes; someone else's order: no; another courier's action id: refused", async () => {
    const o = await placeOrder(await createCustomer());
    await setCouriers([{ id: 419, ...(await restaurantPos()) }]);
    await toSearching(o.orderId);
    await createOffers();
    const [off] = await db.read<{ id: string }>("t", "SELECT id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [o.orderId]);
    await acceptOffer(419, off!.id);

    expect(await mayStoreActionPhoto(419, randomUUID(), o.orderId)).toBe(true);
    expect(await mayStoreActionPhoto(420, randomUUID(), o.orderId)).toBe(false); // not his order

    const pickup = randomUUID();
    await applyCourierAction(419, { id: pickup, orderId: o.orderId, kind: "pickup", clientAt: new Date(), photo: `${pickup}.jpg` });
    expect(await mayStoreActionPhoto(419, pickup, o.orderId)).toBe(true); // a re-send of his own action with its photo
    // A re-send never updates the stored action: if it has no photo (or was a conflict), no file is written.
    const conflicted = randomUUID();
    await applyCourierAction(419, { id: conflicted, orderId: o.orderId, kind: "pickup", clientAt: new Date() }); // already picked up
    expect(await mayStoreActionPhoto(419, conflicted, o.orderId)).toBe(false);
    // Reusing someone else's action id would overwrite their photo file: refused.
    await expect(mayStoreActionPhoto(420, pickup, o.orderId)).rejects.toMatchObject({ code: "ACTION_ID_TAKEN" });
    await expect(mayStoreActionPhoto(419, pickup, "1")).rejects.toMatchObject({ code: "ACTION_ID_TAKEN" });
  });
});
