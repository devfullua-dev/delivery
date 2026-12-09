import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { getOrderView } from "@/lib/domain/access";
import { applyCourierAction } from "@/lib/domain/courier";
import { acceptOffer, createOffers } from "@/lib/domain/dispatch";
import { kitchenAccept, kitchenOrders } from "@/lib/domain/kitchen";
import type { Viewer } from "@/lib/session";
import { createCustomer, placeOrder, restaurantPos, restaurantViewer, setCouriers, toSearching } from "./helpers";

const courier = (id: number): Viewer => ({ id, role: "courier", name: "c", restaurantId: null });

describe("role & data isolation", () => {
  it("a customer cannot see someone else's order", async () => {
    const a = await createCustomer();
    const b = await createCustomer();
    const o = await placeOrder(a);
    expect(await getOrderView(a.viewer, o.orderId)).not.toBeNull();
    expect(await getOrderView(b.viewer, o.orderId)).toBeNull();
    expect(await getOrderView({ id: 1, role: "operator", name: "op", restaurantId: null }, o.orderId)).toMatchObject({ viewerKind: "operator" });
  });

  it("a restaurant sees only its own orders and never customer phone/address", async () => {
    const a = await createCustomer();
    const o = await placeOrder(a);
    const own = await getOrderView(restaurantViewer(1), o.orderId);
    expect(own?.customerPhone).toBeNull();
    expect(own?.delivery).toBeNull();
    expect(await getOrderView(restaurantViewer(2), o.orderId)).toBeNull();
    expect((await kitchenOrders(2)).find((x) => x.id === o.orderId)).toBeUndefined();
    await expect(kitchenAccept(2, 502, o.orderId)).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
  });

  it("courier sees phone & exact address only while delivering", async () => {
    const r = await restaurantPos();
    await setCouriers([{ id: 422, lat: r.lat, lng: r.lng }]);
    const a = await createCustomer();
    const o = await placeOrder(a);
    expect(await getOrderView(courier(422), o.orderId)).toBeNull(); // not assigned yet
    await toSearching(o.orderId);
    await createOffers();
    const [off] = await db.read<{ id: string }>("t", "SELECT id FROM courier_offers WHERE order_id = $1 AND state = 'pending'", [o.orderId]);
    await acceptOffer(422, off!.id);
    const during = await getOrderView(courier(422), o.orderId);
    expect(during?.customerPhone).toBeTruthy();
    expect(during?.delivery?.address).toBeTruthy();
    expect(await getOrderView(courier(423), o.orderId)).toBeNull(); // another courier
    await applyCourierAction(422, { id: randomUUID(), orderId: o.orderId, kind: "pickup", clientAt: new Date() });
    await applyCourierAction(422, { id: randomUUID(), orderId: o.orderId, kind: "deliver", clientAt: new Date(), photo: "p.jpg" });
    const after = await getOrderView(courier(422), o.orderId);
    expect(after?.status).toBe("delivered");
    expect(after?.customerPhone).toBeNull();
    expect(after?.delivery).toBeNull();
  });
});
