import { kitchenMenu } from "@/lib/domain/kitchen";
import { json, route } from "@/lib/http";

export const GET = route(["restaurant"], async ({ viewer }) => json(await kitchenMenu(viewer!.restaurantId!)));
