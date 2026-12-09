import { getOrderView } from "@/lib/domain/access";
import { errorResponse } from "@/lib/http";
import { forbidden, unauthorized } from "@/lib/errors";
import { log } from "@/lib/log";
import { redisReady, subscribe, type LiveEvent } from "@/lib/redis";
import { getViewer, type Viewer } from "@/lib/session";
import { config } from "@/lib/config";

export const dynamic = "force-dynamic";

/** Topic-level authorisation: a live stream never leaks events of data the viewer may not read. */
async function canSubscribe(viewer: Viewer | null, topic: string): Promise<boolean> {
  const [kind, id] = topic.split(":");
  if (kind === "menu") return /^\d+$/.test(id ?? "");
  if (!viewer) return false;
  switch (kind) {
    case "order":
      return !!id && (await getOrderView(viewer, id)) !== null;
    case "kitchen":
      return viewer.role === "restaurant" && String(viewer.restaurantId) === id;
    case "courier":
      return viewer.role === "courier" && String(viewer.id) === id;
    case "cart":
    case "customer":
      return viewer.role === "customer" && String(viewer.id) === id;
    case "ops":
      return viewer.role === "operator";
    default:
      return false;
  }
}

/**
 * Server-Sent Events. Each instance holds its own SSE connections and receives events of other
 * instances via Redis pub/sub. Every message is a hint; clients re-fetch authoritative state. A
 * `health` frame tells the client whether Redis fan-out works; if not, the client polls.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const viewer = await getViewer();
    const topics = new URL(req.url).searchParams.getAll("topic").slice(0, 5);
    if (topics.length === 0) throw forbidden();
    for (const t of topics) {
      if (!(await canSubscribe(viewer, t))) throw viewer ? forbidden() : unauthorized();
    }
    const enc = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (ev: LiveEvent | Record<string, unknown>) => {
          try {
            controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
          } catch {
            cleanup();
          }
        };
        controller.enqueue(enc.encode("retry: 3000\n\n"));
        send({ type: "health", redis: redisReady(), instance: config.instanceId() });
        const unsubs = topics.map((t) => subscribe(t, (ev) => send({ ...ev, topic: t })));
        const hb = setInterval(() => send({ type: "health", redis: redisReady(), instance: config.instanceId() }), 10_000);
        cleanup = () => {
          clearInterval(hb);
          unsubs.forEach((u) => u());
          cleanup = () => {};
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        };
        req.signal.addEventListener("abort", () => cleanup());
      },
      cancel() {
        cleanup();
      },
    });
    log.debug("sse.open", { topics });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-store, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
