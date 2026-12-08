import { CreditCounter, TokenBucket } from "./budget.js";
import type { ProviderSnapshot, ProviderSpec } from "./types.js";
export interface CooldownPolicy {
    baseMs: number;
    maxMs: number;
    /** Two ambiguous failures inside this window cool the provider (one does not). */
    strikeWindowMs: number;
}
/** Mutable per-provider state: latency, error rate, cooldown, rate bucket and credit counter. */
export declare class ProviderState {
    readonly id: string;
    readonly spec: ProviderSpec;
    private samples;
    private ewmaMs;
    private errEwma;
    private strikes;
    private consecutiveCools;
    cooldownUntil: number;
    /** Cluster/genesis mismatch: never used for the life of the process. */
    refused: boolean;
    requests: number;
    errors: number;
    rateLimited: number;
    hedgeWins: number;
    readonly bucket: TokenBucket | null;
    readonly credits: CreditCounter | null;
    constructor(spec: ProviderSpec, now: number);
    hasRole(r: "read" | "send" | "stream"): boolean;
    isCooling(now: number): boolean;
    budgetFraction(now: number): number;
    exhausted(now: number): boolean;
    demoted(now: number): boolean;
    recordSuccess(ms: number): void;
    /** `definite`: refused (429/401/403/quota/non-JSON) cools at once; ambiguous (timeout/5xx/network) on the second strike. */
    recordFailure(now: number, kind: {
        definite: boolean;
        rateLimited?: boolean;
        retryAfterMs?: number;
    }, policy: CooldownPolicy): void;
    p50(): number | null;
    p95(): number | null;
    private pct;
    /** Higher is better: (1 - error rate) / latency, times the configured weight. */
    score(): number;
    snapshot(now: number): ProviderSnapshot;
}
