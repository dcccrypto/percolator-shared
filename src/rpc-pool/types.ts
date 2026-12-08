/**
 * Provider-agnostic RPC pool types (perf plan P2.4, ledger/v22-perf-plan-2026-12-08.md).
 *
 * A provider is DATA: an id, a URL taken from an env var by NAME (so a key never lives in config), the roles it may play
 * (read / send / stream), a request-rate limit and an optional credit budget. Free tiers (layer B) and paid endpoints
 * (layer A) are the same kind of entry; switching is configuration only.
 */
export type RpcRole = "read" | "send" | "stream";

export interface CreditBudgetSpec {
  /** Budget window: UTC day or UTC month. */
  period: "day" | "month";
  /** Credits (or request units) the plan allows per window. */
  limit: number;
  /** Cost of a method not listed in `costs` (default 1). */
  defaultCost?: number;
  /** Per-method credit cost, e.g. `{ getProgramAccounts: 10 }`. */
  costs?: Record<string, number>;
}

export interface ProviderSpec {
  id: string;
  /** Resolved URL (may carry a key). Never logged, never returned by `snapshot()`. */
  url: string;
  wsUrl?: string;
  roles: readonly RpcRole[];
  tier?: "free" | "paid";
  /** Sustained requests per second this provider allows us. Undefined = unlimited (local bucket off). */
  rps?: number;
  /** Bucket capacity (default = rps). */
  burst?: number;
  credits?: CreditBudgetSpec;
  /** Static extra headers (e.g. an auth header). Never logged. */
  headers?: Record<string, string>;
  /** Multiplies the health score; > 1 prefers this provider. Default 1. */
  weight?: number;
}

export type RpcPoolErrorCode = "unavailable" | "rate_limited" | "budget_exhausted" | "stale" | "request";

/** The only error kind the pool throws, generic on purpose: no URL, host or key ever appears in `message`. */
export class RpcPoolError extends Error {
  readonly code: RpcPoolErrorCode;
  /** JSON-RPC error code when the node itself rejected the request (code === "request"). */
  readonly rpcCode?: number;
  /** For send errors: the locally computed signature of the transaction, so the caller can look it up instead of re-signing. */
  readonly signature?: string;
  constructor(code: RpcPoolErrorCode, message: string, rpcCode?: number, signature?: string) {
    super(message);
    this.name = "RpcPoolError";
    if (signature !== undefined) this.signature = signature;
    this.code = code;
    this.rpcCode = rpcCode;
  }
}

/**
 * A send that may have been processed (timeout, dropped connection, 5xx after the body left) on every route.
 * The transaction might land: poll `signature`; never re-sign it with a fresh blockhash until the old one has expired.
 */
export class SendAmbiguousError extends RpcPoolError {
  readonly signature: string;
  constructor(signature: string) {
    super("unavailable", "send outcome unknown on every route; poll the signature before re-sending");
    this.name = "SendAmbiguousError";
    this.signature = signature;
  }
}

export interface ProviderSnapshot {
  id: string;
  tier: "free" | "paid" | "unknown";
  roles: readonly RpcRole[];
  state: "ok" | "cooling" | "demoted" | "exhausted" | "refused";
  score: number;
  latencyMsP50: number | null;
  latencyMsP95: number | null;
  requests: number;
  errors: number;
  rateLimited: number;
  hedgeWins: number;
  /** Fraction of the credit budget used in the current window (0–1+), null when no budget is configured. */
  creditsUsed: number | null;
  cooldownMsLeft: number;
}

export interface PoolTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}
