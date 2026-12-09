import { getCourierState } from "@/lib/domain/courier";
import { json, route } from "@/lib/http";

export const GET = route(["courier"], async ({ viewer }) => json(await getCourierState(viewer!.id)));
