import { getOrderView } from "@/lib/domain/access";
import { notFound } from "@/lib/errors";
import { json, route } from "@/lib/http";

export const GET = route<{ id: string }>(["customer", "operator", "restaurant", "courier"], async ({ viewer, params }) => {
  const view = await getOrderView(viewer!, params.id);
  if (!view) throw notFound("Замовлення не знайдено");
  return json(view);
});
