import { RpcPool, type RpcPoolOptions } from "./pool.js";
import type { CreditBudgetSpec, ProviderSpec, RpcRole } from "./types.js";
/**
 * Pool configuration from the environment, behind a flag.
 *
 *   RPC_POOL_ENABLED  "1" | "true" turns the pool on. Anything else: `createRpcPoolFromEnv` returns null and callers keep
 *                     their existing RPC path unchanged.
 *   RPC_PROFILE       "free" (default) | "prod": which entries are active (an entry lists the profiles it belongs to).
 *   RPC_NETWORK       "devnet" | "mainnet": only entries for that network are used (required when the flag is on).
 *   RPC_PROVIDERS     JSON array of entries. A URL (which may carry a key) is NEVER in this JSON: `urlEnv` names the env var that
 *                     holds it. An entry whose env var is unset is skipped (listed in `skipped`), so one list can describe the
 *                     free and the paid setup and switch between them by profile and by which keys exist.
 *
 * Entry: { id, network, profiles?: ["free","prod"], roles: ["read","send","stream"], urlEnv, wsUrlEnv?, tier?, rps?, burst?,
 *          credits?: { period: "day"|"month", limit, defaultCost?, costs? }, weight? }
 */
export interface PoolEntry {
    id: string;
    network: "devnet" | "mainnet";
    profiles?: readonly ("free" | "prod")[];
    roles: readonly RpcRole[];
    urlEnv: string;
    wsUrlEnv?: string;
    tier?: "free" | "paid";
    rps?: number;
    burst?: number;
    credits?: CreditBudgetSpec;
    weight?: number;
}
export interface LoadedPoolConfig {
    providers: ProviderSpec[];
    /** Entry ids skipped because their env var is unset or the entry is for another profile/network. Safe to log. */
    skipped: string[];
}
export declare function poolEnabled(env: NodeJS.ProcessEnv): boolean;
/** Parse RPC_PROVIDERS. Throws with a message that never contains a URL or key (a typo must fail at boot, not in an outage). */
export declare function loadPoolConfig(env: NodeJS.ProcessEnv): LoadedPoolConfig;
/** The flag gate: null unless RPC_POOL_ENABLED is on (callers then keep their current RPC path). Throws if enabled with no usable provider. */
export declare function createRpcPoolFromEnv(env?: NodeJS.ProcessEnv, opts?: RpcPoolOptions): {
    pool: RpcPool;
    skipped: string[];
} | null;
