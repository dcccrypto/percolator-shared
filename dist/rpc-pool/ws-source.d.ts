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
    addEventListener(type: "open" | "message" | "close" | "error", fn: (ev: {
        data?: unknown;
    }) => void): void;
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
export declare class WebSocketAccountSource implements StreamSource {
    readonly id: string;
    private readonly url;
    private readonly opts;
    readonly kind: "ws";
    constructor(id: string, url: string, opts?: WebSocketAccountSourceOptions);
    start(keys: readonly string[], onUpdate: (u: AccountUpdate) => void, onError: (e: Error) => void, onAlive?: () => void): Promise<StopFn>;
}
