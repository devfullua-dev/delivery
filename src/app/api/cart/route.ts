import { acceptCartPrices, getCart, removeStoppedFromCart, setCartItem } from "@/lib/domain/cart";
import { badRequest } from "@/lib/errors";
import { json, readJson, route } from "@/lib/http";

export const GET = route(["customer"], async ({ viewer }) => json(await getCart(viewer!.id)));

export const POST = route(["customer"], async ({ req, viewer }) => {
  const body = await readJson<{ action?: string; dishId?: number; qty?: number; replace?: boolean }>(req);
  switch (body.action ?? "set") {
    case "set":
      if (!Number.isInteger(body.dishId) || !Number.isInteger(body.qty)) throw badRequest("dishId і qty обов'язкові");
      return json(await setCartItem(viewer!.id, body.dishId!, body.qty!, body.replace === true));
    case "accept_prices":
      return json(await acceptCartPrices(viewer!.id));
    case "remove_stopped":
      return json(await removeStoppedFromCart(viewer!.id));
    default:
      throw badRequest("Невідома дія");
  }
});
