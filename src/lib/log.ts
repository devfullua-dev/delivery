import { config } from "./config";

type Level = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

/**
 * Structured JSON-lines logger. Every line carries the instance id so that logs of both
 * app instances can be merged (`docker compose logs app1 app2`) and still be attributable.
 */
function write(level: Level, evt: string, fields: LogFields): void {
  if (process.env.LOG_SILENT === "true") return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    instance: config.instanceId(),
    evt,
    ...fields,
  });
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
}

export const log = {
  debug: (evt: string, f: LogFields = {}) => write("debug", evt, f),
  info: (evt: string, f: LogFields = {}) => write("info", evt, f),
  warn: (evt: string, f: LogFields = {}) => write("warn", evt, f),
  error: (evt: string, f: LogFields = {}) => write("error", evt, f),
};

export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
