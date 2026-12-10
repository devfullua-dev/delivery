"use client";

import { kv, outbox, type OutboxItem } from "./idb";

export interface Notice {
  id: string;
  kind: "conflict" | "error" | "info";
  text: string;
  at: string;
}

export interface SyncResult {
  sent: number;
  online: boolean;
  /** The session expired / belongs to someone else and could not be restored: the queue is kept. */
  authLost: boolean;
  notices: Notice[];
}

async function addNotices(list: Notice[]) {
  if (!list.length) return;
  const cur = (await kv.get<Notice[]>("notices")) ?? [];
  await kv.set("notices", [...list, ...cur].slice(0, 30));
}

/** 401 (expired), 403 (other role) or 409 COURIER_MISMATCH (cookie of another courier): never drop data. */
async function isAuthProblem(res: Response): Promise<boolean> {
  if (res.status === 401 || res.status === 403) return true;
  if (res.status !== 409) return false;
  const body = (await res.clone().json().catch(() => null)) as { error?: { code?: string } } | null;
  return body?.error?.code === "COURIER_MISMATCH";
}

/**
 * Flush the outbox in order. Exactly-once is guaranteed by the server (action UUID / track PK);
 * the client guarantees order and persistence:
 *  - an item leaves IndexedDB ONLY after the server accepted it (2xx). Network errors, 5xx and auth
 *    problems keep everything in place — an expired session never punches holes in the track;
 *  - on 401 nothing is re-authenticated behind the courier's back (a courier id is not a credential):
 *    the queue stays on the device and is sent after the courier logs in again explicitly;
 *  - items recorded under another courier id are never sent with the current cookie;
 *  - GPS points carry `recordedAt` (device time) and the batch carries `sentAt`, so the server can
 *    correct device clock skew; actions go strictly one by one in queue order.
 * Web Locks serialise flushing between several open tabs.
 */
export async function flushOutbox(courierId: number): Promise<SyncResult> {
  const run = async (): Promise<SyncResult> => {
    const items = (await outbox.all()).filter((i) => i.courierId === undefined || i.courierId === courierId);
    const notices: Notice[] = [];
    let sent = 0;

    /** Returns null when offline. */
    const send = async (make: () => RequestInit & { url: string }): Promise<Response | null> => {
      const { url, ...init } = make();
      try {
        return await fetch(url, init);
      } catch {
        return null;
      }
    };

    const track = items.filter((i): i is Extract<OutboxItem, { type: "track" }> => i.type === "track");
    for (let i = 0; i < track.length; i += 500) {
      const chunk = track.slice(i, i + 500);
      const res = await send(() => ({
        url: "/api/courier/locations",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ courierId, sentAt: new Date().toISOString(), points: chunk.map((p) => ({ lat: p.lat, lng: p.lng, recordedAt: p.at })) }),
      }));
      if (!res) return { sent, online: false, authLost: false, notices };
      if (await isAuthProblem(res)) return { sent, online: true, authLost: true, notices };
      if (!res.ok) break; // 5xx / unexpected: keep the points, still try the actions, retry later
      await outbox.removeMany(chunk.map((p) => p.seq!));
      sent += chunk.length;
    }

    const actions = items.filter((i): i is Extract<OutboxItem, { type: "action" }> => i.type === "action").sort((a, b) => a.seq! - b.seq!);
    // Device clock offset, measured once per flush on a tiny request (not on the action request,
    // whose photo upload time would look like clock skew).
    let clockOffsetMs: number | null = null;
    if (actions.length > 0) {
      const t0 = Date.now();
      const res = await send(() => ({ url: "/api/courier/clock", method: "GET", cache: "no-store" }));
      if (!res) return { sent, online: false, authLost: false, notices };
      if (await isAuthProblem(res)) return { sent, online: true, authLost: true, notices };
      const t1 = Date.now();
      const body = (await res.json().catch(() => null)) as { now?: unknown } | null;
      if (res.ok && typeof body?.now === "number" && t1 - t0 < 10_000) clockOffsetMs = Math.round(body.now - (t0 + t1) / 2);
    }
    for (const a of actions) {
      const res = await send(() => {
        const form = new FormData();
        form.set("meta", JSON.stringify({ id: a.id, orderId: a.orderId, kind: a.kind, clientAt: a.clientAt, clockOffsetMs, courierId }));
        if (a.photo) form.set("photo", a.photo, `${a.id}.jpg`);
        return { url: "/api/courier/actions", method: "POST", body: form };
      });
      if (!res) return { sent, online: false, authLost: false, notices }; // offline: keep the order, try later
      if (await isAuthProblem(res)) {
        await outbox.put({ ...a, attempts: a.attempts + 1, lastError: `HTTP ${res.status}` });
        return { sent, online: true, authLost: true, notices };
      }
      if (res.status >= 500) {
        await outbox.put({ ...a, attempts: a.attempts + 1, lastError: `HTTP ${res.status}` });
        return { sent, online: true, authLost: false, notices };
      }
      const body = (await res.json().catch(() => null)) as { result?: string; message?: string | null; error?: { message: string } } | null;
      if (res.ok && body?.result === "conflict") {
        notices.push({ id: a.id, kind: "conflict", text: body.message ?? "Конфлікт: дію не застосовано", at: new Date().toISOString() });
      } else if (!res.ok) {
        // A definitive business answer (4xx): the action can never succeed; tell the courier.
        notices.push({ id: a.id, kind: "error", text: body?.error?.message ?? `Дію відхилено (HTTP ${res.status})`, at: new Date().toISOString() });
      }
      await outbox.remove(a.seq!);
      sent++;
    }
    await addNotices(notices);
    return { sent, online: true, authLost: false, notices };
  };
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    return navigator.locks.request("courier-outbox", run);
  }
  return run();
}

/** Downscale a photo before storing it offline (keeps IndexedDB small). */
export async function compressPhoto(file: File): Promise<Blob> {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1280 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d")?.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.8));
    return blob ?? file;
  } catch {
    return file;
  }
}
