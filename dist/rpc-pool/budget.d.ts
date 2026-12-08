import type { CreditBudgetSpec } from "./types.js";
/** Token bucket: `rps` tokens per second, capacity `burst`. Time is injected so tests need no real clock. */
export declare class TokenBucket {
    private readonly rps;
    private readonly burst;
    private tokens;
    private last;
    constructor(rps: number, burst: number, now: number);
    tryTake(now: number): boolean;
}
/** Credits spent in the current UTC window; resets when the window rolls over. */
export declare class CreditCounter {
    private readonly spec;
    private key;
    private used;
    constructor(spec: CreditBudgetSpec);
    cost(method: string): number;
    private roll;
    add(method: string, now: number): void;
    /** Used / limit in the current window. */
    fraction(now: number): number;
}
/** Above this share of its budget a provider is demoted to hedge-only (tried after the others). */
export declare const DEMOTE_AT = 0.8;
