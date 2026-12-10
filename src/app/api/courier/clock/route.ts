import { json, route } from "@/lib/http";

/**
 * Server time for the courier app to measure its clock offset on a tiny request. Measuring it on the
 * action request itself would count the photo upload time (the load balancer buffers the whole body)
 * as clock skew.
 */
export const GET = route(["courier"], async () => json({ now: Date.now() }));
