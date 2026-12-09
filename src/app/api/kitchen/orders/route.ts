import { kitchenOrders } from "@/lib/domain/kitchen";
import { json, route } from "@/lib/http";

export const GET = route(["restaurant"], async ({ viewer }) => json(await kitchenOrders(viewer!.restaurantId!)));
