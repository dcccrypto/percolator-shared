import type { PoolTimers } from "./types.js";
/**
 * Stream pool: one interface for account updates whether they come from Yellowstone gRPC (paid, mainnet), a WebSocket
 * `accountSubscribe` (free) or polling (last resort). The pool keeps ONE source active, de-duplicates by (account, slot),
 * watches for silence, fails over down the preference list and then calls `resync` so no update is missed in the gap.
 */
export interface AccountUpdate {
    pubkey: string;
    slot: number;
    /** base64 account data. */
    data: string;
    source: string;
}
export type StopFn = () => void | Promise<void>;
export interface StreamSource {
    id: string;
    kind: "grpc" | "ws" | "poll";
    /** `onAlive` (optional) lets a source prove liveness without an account update (e.g. a slot heartbeat on a quiet market). */
    start(keys: readonly string[], onUpdate: (u: AccountUpdate) => void, onError: (e: Error) => void, onAlive?: () => void): Promise<StopFn>;
}
export interface StreamPoolOptions {
    /** No message from the active source for this long = failover (default 5 s). */
    staleMs?: number;
    /** A failed source is not retried for this long (default 30 s). */
    retryAfterMs?: number;
    /** Called after every switch with the account keys; returns the current values so the gap is closed. */
    resync?: (keys: readonly string[]) => Promise<AccountUpdate[]>;
    now?: () => number;
    /** Called when a source fails to start or reports an error (id plus a short reason, never a URL). */
    onSourceError?: (id: string, reason: string) => void;
    timers?: PoolTimers & {
        setInterval(fn: () => void, ms: number): unknown;
        clearInterval(h: unknown): void;
    };
}
export declare class StreamPool {
    private readonly sources;
    private readonly opts;
    private readonly staleMs;
    private readonly retryAfterMs;
    private readonly now;
    private readonly timers;
    private readonly failedAt;
    private readonly lastSlot;
    private active;
    private stopActive;
    private lastMsg;
    private watchdog;
    private running;
    private switching;
    private keys;
    /** A source reported an error while a switch was in flight; handled once the switch ends. */
    private pendingFail;
    /** The source whose start() is in flight inside switchTo (-1 when none). */
    private starting;
    private onUpdate;
    /** Source switches since start (metrics). */
    switches: number;
    constructor(sources: readonly StreamSource[], opts?: StreamPoolOptions);
    activeSource(): {
        id: string;
        kind: StreamSource["kind"];
    } | null;
    start(keys: readonly string[], onUpdate: (u: AccountUpdate) => void): Promise<StopFn>;
    private deliver;
    private stopAll;
    /** Call the observability hook without letting a throwing hook break failover. Reasons are redacted of URLs. */
    private report;
    private stopCurrent;
    /** Start the first source at or after `from` (wrapping once) that is not in its retry cool-off. */
    private switchP;
    private switchTo;
    private doSwitchTo;
    private onSourceError;
    private tick;
}
/** Last-resort source: poll `getMultipleAccounts` through any `read(method, params)` and emit accounts whose data or slot moved. */
export declare class PollingAccountSource implements StreamSource {
    readonly id: string;
    private readonly rpc;
    private readonly intervalMs;
    private readonly timers;
    readonly kind: "poll";
    constructor(id: string, rpc: {
        read<T>(method: string, params: unknown[], o?: {
            maxStaleSlots?: number;
        }): Promise<T>;
    }, intervalMs?: number, timers?: Pick<NonNullable<StreamPoolOptions["timers"]>, "setInterval" | "clearInterval">);
    start(keys: readonly string[], onUpdate: (u: AccountUpdate) => void, _onError?: (e: Error) => void, onAlive?: () => void): Promise<StopFn>;
}
/** Replace anything that looks like a URL (may carry an API key) before it reaches a log or hook. */
export declare function redactUrls(s: string): string;
