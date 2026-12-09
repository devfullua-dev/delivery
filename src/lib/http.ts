import { NextResponse } from "next/server";
import { config } from "./config";
import { AppError, forbidden, unauthorized } from "./errors";
import { errMessage, log } from "./log";
import { getViewer, type Role, type Viewer } from "./session";

export const PRIVATE_HEADERS = { "Cache-Control": "private, no-store" } as const;

export function json(data: unknown, init: ResponseInit = {}): NextResponse {
  return NextResponse.json(data, { ...init, headers: { ...PRIVATE_HEADERS, "X-Instance": config.instanceId(), ...(init.headers ?? {}) } });
}

export function errorResponse(e: unknown): NextResponse {
  if (e instanceof AppError) {
    return json({ error: { code: e.code, message: e.message, details: e.details } }, { status: e.status });
  }
  const code = (e as { code?: string }).code;
  if (code === "ECONNREFUSED" || code === "57P01" || code === "53300") {
    log.error("http.storage_unavailable", { error: errMessage(e) });
    return json({ error: { code: "STORAGE_UNAVAILABLE", message: "Сховище тимчасово недоступне, спробуйте за хвилину" } }, { status: 503 });
  }
  log.error("http.unhandled", { error: errMessage(e), stack: e instanceof Error ? e.stack : undefined });
  return json({ error: { code: "INTERNAL", message: "Внутрішня помилка сервера" } }, { status: 500 });
}

/** Wrap a route handler: role check + uniform error handling + private no-store headers. */
export function route<C>(roles: Role[] | "public", fn: (ctx: { req: Request; viewer: Viewer | null; params: C }) => Promise<Response>) {
  return async (req: Request, routeCtx: { params: Promise<C> }): Promise<Response> => {
    try {
      const viewer = await getViewer();
      if (roles !== "public") {
        if (!viewer) throw unauthorized();
        if (!roles.includes(viewer.role)) throw forbidden();
      }
      const params = routeCtx?.params ? await routeCtx.params : ({} as C);
      return await fn({ req, viewer, params });
    } catch (e) {
      return errorResponse(e);
    }
  };
}

export async function readJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new AppError(400, "BAD_JSON", "Некоректне тіло запиту");
  }
}
