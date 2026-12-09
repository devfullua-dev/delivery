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
  notices: Notice[];
}

async function addNotices(list: Notice[]) {
  if (!list.length) return;
  const cur = (await kv.get<Notice[]>("notices")) ?? [];
  await kv.set("notices", [...list, ...cur].slice(0, 30));
}

/**
 * Flush the outbox in order. Exactly-once is guaranteed by the server (action UUID / track PK);
 * the client only guarantees order and persistence:
 *  - GPS points are sent as one batch (deduplicated server-side by timestamp);
 *  - actions are sent strictly one by one in queue order; a network failure stops the loop (retry later);
 *  - a server answer (applied OR conflict) removes the action from the queue; conflicts become notices.
 * Web Locks serialise flushing between several open tabs.
 */
export async function flushOutbox(): Promise<SyncResult> {
  const run = async (): Promise<SyncResult> => {
    const items = await outbox.all();
    const notices: Notice[] = [];
    let sent = 0;
    const track = items.filter((i): i is Extract<OutboxItem, { type: "track" }> => i.type === "track");
    if (track.length) {
      for (let i = 0; i < track.length; i += 500) {
        const chunk = track.slice(i, i + 500);
        try {
          const res = await fetch("/api/courier/locations", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ points: chunk.map((p) => ({ lat: p.lat, lng: p.lng, at: p.at })) }),
          });
          if (res.status >= 500) return { sent, online: true, notices };
          await outbox.removeMany(chunk.map((p) => p.seq!));
          sent += chunk.length;
        } catch {
          return { sent, online: false, notices };
        }
      }
    }
    const actions = items.filter((i): i is Extract<OutboxItem, { type: "action" }> => i.type === "action").sort((a, b) => a.seq! - b.seq!);
    for (const a of actions) {
      const form = new FormData();
      form.set("meta", JSON.stringify({ id: a.id, orderId: a.orderId, kind: a.kind, clientAt: a.clientAt }));
      if (a.photo) form.set("photo", a.photo, `${a.id}.jpg`);
      let res: Response;
      try {
        res = await fetch("/api/courier/actions", { method: "POST", body: form });
      } catch {
        return { sent, online: false, notices }; // offline: keep the order, try later
      }
      if (res.status >= 500 || res.status === 401) {
        await outbox.put({ ...a, attempts: a.attempts + 1, lastError: `HTTP ${res.status}` });
        return { sent, online: true, notices };
      }
      const body = (await res.json().catch(() => null)) as { result?: string; message?: string | null; error?: { message: string } } | null;
      if (res.ok && body?.result === "conflict") {
        notices.push({ id: a.id, kind: "conflict", text: body.message ?? "Конфлікт: дію не застосовано", at: new Date().toISOString() });
      } else if (!res.ok) {
        notices.push({ id: a.id, kind: "error", text: body?.error?.message ?? `Дію відхилено (HTTP ${res.status})`, at: new Date().toISOString() });
      }
      await outbox.remove(a.seq!);
      sent++;
    }
    await addNotices(notices);
    return { sent, online: true, notices };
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
