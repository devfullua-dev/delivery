import path from "node:path";
import { config } from "./config";

/** Shared-volume directory for delivery photos (same path in every instance). */
export function uploadPath(file?: string): string {
  const dir = path.resolve(/* turbopackIgnore: true */ config.uploadDir());
  return file ? path.join(/* turbopackIgnore: true */ dir, file) : dir;
}
