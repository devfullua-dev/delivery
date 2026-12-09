import { redirect } from "next/navigation";
import type { Role, Viewer } from "./session";

/**
 * Page guard: anonymous visitors and users of another role are sent to /login, which then
 * explains why (wrong role) and returns to `path` after picking a matching user.
 */
export function requireRole(viewer: Viewer | null, role: Role, path: string): asserts viewer is Viewer {
  if (viewer && viewer.role === role) return;
  redirect(`/login?next=${encodeURIComponent(path)}&role=${role}${viewer ? "&denied=1" : ""}`);
}
