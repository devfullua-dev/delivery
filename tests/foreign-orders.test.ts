import { describe, expect, it } from "vitest";
import { cancelOrder } from "@/lib/domain/cancel";
import { kitchenAccept, kitchenReady } from "@/lib/domain/kitchen";
import { createCustomer, placeOrder } from "./helpers";

describe("someone else's order looks like a missing one", () => {
  it("customer cannot learn another customer's order status by cancelling it", async () => {
    const owner = await createCustomer();
    const stranger = await createCustomer();
    const { orderId } = await placeOrder(owner);
    await expect(
      cancelOrder({ orderId, actor: { role: "customer", id: stranger.id }, reason: "customer_request", guardCustomerId: stranger.id }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("another restaurant gets 404, the own restaurant gets a readable 409", async () => {
    const c = await createCustomer();
    const { orderId } = await placeOrder(c);
    await expect(kitchenReady(2, 502, String(orderId))).rejects.toMatchObject({ status: 404 });
    await expect(kitchenAccept(2, 502, String(orderId))).rejects.toMatchObject({ status: 404 });
    await expect(kitchenReady(1, 501, String(orderId))).rejects.toMatchObject({ status: 409 });
  });
});
