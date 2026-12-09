"use client";

import { useEffect, useRef, useState } from "react";

export interface LiveMessage {
  type: string;
  topic?: string;
  [k: string]: unknown;
}

export interface LiveStatus {
  connected: boolean;
  redis: boolean;
  instance: string | null;
}

/**
 * Live updates via SSE with an automatic polling fallback.
 * - SSE connected and Redis fan-out healthy => events arrive within milliseconds; we still poll
 *   every `safetyMs` as a safety net (missed events during reconnects).
 * - SSE down or Redis down (events from the other instance are not delivered) => poll every `pollMs`.
 */
export function useLive(topics: string[], onEvent: (m: LiveMessage) => void, opts: { onPoll?: () => void; pollMs?: number; safetyMs?: number } = {}): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>({ connected: false, redis: true, instance: null });
  const evRef = useRef(onEvent);
  const pollRef = useRef(opts.onPoll);
  useEffect(() => {
    evRef.current = onEvent;
    pollRef.current = opts.onPoll;
  });
  const key = topics.join("|");

  useEffect(() => {
    if (!key) return;
    const qs = key.split("|").map((t) => `topic=${encodeURIComponent(t)}`).join("&");
    let es: EventSource | null = null;
    let closed = false;
    const open = () => {
      if (closed) return;
      es = new EventSource(`/api/events?${qs}`);
      es.onopen = () => setStatus((s) => ({ ...s, connected: true }));
      es.onmessage = (e) => {
        try {
          const m = JSON.parse(e.data) as LiveMessage;
          if (m.type === "health") {
            setStatus({ connected: true, redis: m.redis === true, instance: typeof m.instance === "string" ? m.instance : null });
            return;
          }
          evRef.current(m);
        } catch {
          /* ignore */
        }
      };
      es.onerror = () => {
        setStatus((s) => ({ ...s, connected: false }));
      };
    };
    open();
    return () => {
      closed = true;
      es?.close();
    };
  }, [key]);

  const degraded = !status.connected || !status.redis;
  const interval = degraded ? (opts.pollMs ?? 4000) : (opts.safetyMs ?? 30000);
  useEffect(() => {
    if (!pollRef.current) return;
    const t = setInterval(() => pollRef.current?.(), interval);
    return () => clearInterval(t);
  }, [interval]);

  return status;
}

export function LiveBadge({ status }: { status: LiveStatus }) {
  if (status.connected && status.redis)
    return (
      <span className="badge badge-ok" title={`SSE через ${status.instance ?? "?"}`}>
        <span className="dot dot-ok" /> онлайн-оновлення
      </span>
    );
  return (
    <span className="badge badge-warn" title="Живі оновлення тимчасово недоступні — дані оновлюються опитуванням кожні 4 с">
      <span className="dot dot-warn pulse" /> {status.connected ? "Redis недоступний: опитування" : "перепідключення…"}
    </span>
  );
}
