import { type CooldownPolicy } from "./health.js";
import { type PoolTimers, type ProviderSnapshot, type ProviderSpec } from "./types.js";
export interface RpcPoolOptions {
    fetchImpl?: typeof fetch;
    now?: () => number;
    timers?: PoolTimers;
    /** Per-attempt timeout (default 8 s). */
    requestTimeoutMs?: number;
    /** A hedge (second provider) starts after the first provider's recent p95, clamped to [floor, cap]. Defaults 150 / 1000 ms. */
    hedgeFloorMs?: number;
    hedgeCapMs?: number;
    /** Hedge delay for a provider with no samples yet (default 250 ms). */
    hedgeDefaultMs?: number;
    /** A result whose context slot is more than this many slots behind the best slot seen (per commitment) is rejected. Default 0 (strict: never serve an older slot; raise it to tolerate some lag). */
    maxStaleSlots?: number;
    cooldown?: Partial<CooldownPolicy>;
    /** Most providers one read may touch (default 3). */
    maxAttempts?: number;
}
export interface ReadOptions {
    /** Default true. Never hedged regardless: heavy scans and mutating methods. */
    hedge?: boolean;
    maxAttempts?: number;
    /** Override the stale-slot tolerance for this call. 0 = never accept a result older than the best slot seen (price reads). */
    maxStaleSlots?: number;
}
export interface SendOptions {
    skipPreflight?: boolean;
    /** Broadcast to at most this many send routes at once (default 3). */
    maxRoutes?: number;
    preflightCommitment?: "processed" | "confirmed" | "finalized";
}
/** Methods never hedged: expensive for the provider, and a hedge doubles the bill. */
export declare const HEAVY_METHODS: ReadonlySet<string>;
/** First signature of a serialized transaction (what `sendTransaction` will return), base58. */
export declare function signatureOf(raw: Uint8Array | string): string;
/**
 * Provider-agnostic RPC pool: scored selection, hedged reads with a slot watermark, per-provider rate/credit budgets, and
 * separate read / send paths. Nothing here knows a provider's name; behaviour comes from the {@link ProviderSpec} list.
 * Errors are generic: no URL, host or key ever appears in a message, a snapshot or a log line from this module.
 */
export declare class RpcPool {
    private readonly providers;
    private readonly fetchImpl;
    private readonly now;
    private readonly timers;
    private readonly requestTimeoutMs;
    private readonly hedgeFloorMs;
    private readonly hedgeCapMs;
    private readonly hedgeDefaultMs;
    private readonly maxStaleSlots;
    private readonly cd;
    private readonly maxAttempts;
    private readonly watermark;
    private seq;
    constructor(specs: readonly ProviderSpec[], opts?: RpcPoolOptions);
    /** Redacted per-provider view for /health and metrics (ids only: no URL, host or key). */
    snapshot(): ProviderSnapshot[];
    private candidates;
    private attempt;
    private scrub;
    private finalError;
    /**
     * Idempotent read. Asks the best-scored provider; when it has not answered within its recent p95 (clamped), asks the
     * next and takes the first valid answer, aborting the other. Heavy scans are sequential, never hedged. A result older
     * than the best slot already seen for that commitment is rejected, so a faster-but-stale node can never win.
     */
    read<T = unknown>(method: string, params?: unknown[], o?: ReadOptions): Promise<T>;
    /** Seed latency scores: one cheap `getSlot` to every read provider at once. Returns the snapshot. */
    probeAll(): Promise<ProviderSnapshot[]>;
    /** Refuse (for the life of the process) any provider whose genesis hash differs from `expected`. Returns refused ids. */
    verifyCluster(expectedGenesis: string): Promise<string[]>;
    /**
     * Broadcast one already-signed transaction to several send routes at once and return the signature from the first that
     * accepts it. Solana de-duplicates by signature, so duplicates are safe. Does not re-sign, does not retry with a new
     * blockhash. A node's explicit rejection throws RpcPoolError("request"); if every route's outcome is unknown the
     * transaction may still land and {@link SendAmbiguousError} carries its signature.
     */
    send(raw: Uint8Array | string, o?: SendOptions): Promise<string>;
    /** Poll `getSignatureStatuses` through the read pool until `commitment` is reached or `timeoutMs` passes. */
    confirm(signature: string, o?: {
        commitment?: "processed" | "confirmed" | "finalized";
        timeoutMs?: number;
        pollMs?: number;
    }): Promise<{
        slot: number;
        confirmationStatus: string;
    }>;
}
