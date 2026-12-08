import type { AccountUpdate, StopFn, StreamSource } from "./stream.js";

/**
 * Free-tier stream source: Solana JSON-RPC `accountSubscribe` over a WebSocket (perf plan e2e-latency-plan-1208 §3.1).
 *
 * One socket per source; every key subscribed with base64 encoding at the chosen commitment. A `slotSubscribe`
 * heartbeat proves the socket is alive even when the watched accounts are quiet (a quiet pool is normal), so the
 * StreamPool watchdog only fails over on a dead socket, not on a quiet market. The URL may carry a key: it is never
 * logged and never appears in an error message.
 */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "message" | "close" | "error", fn: (ev: { data?: unknown }) => void): void;
}
export type WebSocketFactory = (url: string) => WebSocketLike;

export interface WebSocketAccountSourceOptions {
  commitment?: "processed" | "confirmed" | "finalized";
  /** Open + all subscriptions acknowledged within this, or start() rejects (default 5 s). */
  openTimeoutMs?: number;
  /** Subscribe to slots as a liveness heartbeat (default true). */
  slotHeartbeat?: boolean;
  /** Minimum gap between heartbeat callbacks (default 1 s). */
  heartbeatEveryMs?: number;
  factory?: WebSocketFactory;
  now?: () => number;
}

function defaultFactory(): WebSocketFactory {
  const G = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (!G) throw new Error("no WebSocket implementation: pass options.factory (e.g. from the ws package)");
  return (url) => new G(url);
}

function text(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data as Uint8Array);
  return String(data);
}

export class WebSocketAccountSource implements StreamSource {
  readonly kind = "ws" as const;
  constructor(
    readonly id: string,
    private readonly url: string,
    private readonly opts: WebSocketAccountSourceOptions = {},
  ) {}

  async start(
    keys: readonly string[],
    onUpdate: (u: AccountUpdate) => void,
    onError: (e: Error) => void,
    onAlive?: () => void,
  ): Promise<StopFn> {
    const factory = this.opts.factory ?? defaultFactory();
    const commitment = this.opts.commitment ?? "processed";
    const now = this.opts.now ?? Date.now;
    const heartbeat = this.opts.slotHeartbeat ?? true;
    const every = this.opts.heartbeatEveryMs ?? 1000;
    let ws: WebSocketLike;
    try {
      ws = factory(this.url);
    } catch {
      throw new Error(`stream ${this.id}: connect failed`);
    }
    const subToKey = new Map<number, string>();
    const reqToKey = new Map<number, string | null>(); // null = the slot heartbeat
    let pending = keys.length + (heartbeat ? 1 : 0);
    let started = false;
    let stopped = false;
    let lastAlive = 0;
    let reported = false; // error then close is one failure

    return await new Promise<StopFn>((resolve, reject) => {
      const fail = (why: string) => {
        if (stopped) return;
        if (!started) {
          stopped = true;
          clearTimeout(timer);
          try { ws.close(); } catch { /* already closed */ }
          reject(new Error(`stream ${this.id}: ${why}`));
        } else {
          if (reported) return;
          reported = true;
          onError(new Error(`stream ${this.id}: ${why}`));
        }
      };
      const timer = setTimeout(() => fail("open/subscribe timeout"), this.opts.openTimeoutMs ?? 5000);
      const stop: StopFn = () => {
        stopped = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* already closed */ }
      };
      const ready = () => {
        if (started || pending > 0) return;
        started = true;
        clearTimeout(timer);
        resolve(stop);
      };
      ws.addEventListener("open", () => {
        let id = 1;
        for (const k of keys) {
          reqToKey.set(id, k);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: id++, method: "accountSubscribe", params: [k, { encoding: "base64", commitment }] }));
        }
        if (heartbeat) {
          reqToKey.set(id, null);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "slotSubscribe", params: [] }));
        }
        ready(); // zero keys and no heartbeat
      });
      ws.addEventListener("message", (ev) => {
        let m: { id?: number; result?: unknown; error?: unknown; method?: string; params?: { subscription: number; result: unknown } };
        try { m = JSON.parse(text(ev.data)); } catch { return; }
        if (m.id !== undefined && reqToKey.has(m.id)) {
          if (m.error !== undefined || typeof m.result !== "number") return fail("subscribe rejected");
          const k = reqToKey.get(m.id);
          if (k) subToKey.set(m.result, k);
          reqToKey.delete(m.id);
          pending--;
          return ready();
        }
        if (heartbeat && m.method === "slotNotification") {
          const t = now();
          if (onAlive && t - lastAlive >= every) { lastAlive = t; onAlive(); }
          return;
        }
        if (m.method === "accountNotification" && m.params) {
          const key = subToKey.get(m.params.subscription);
          const r = m.params.result as { context?: { slot?: number }; value?: { data?: [string, string] } | null };
          if (!key || !r?.value?.data || typeof r.context?.slot !== "number") return;
          onUpdate({ pubkey: key, slot: r.context.slot, data: r.value.data[0], source: this.id });
        }
      });
      ws.addEventListener("close", () => fail("socket closed"));
      ws.addEventListener("error", () => fail("socket error"));
    });
  }
}
