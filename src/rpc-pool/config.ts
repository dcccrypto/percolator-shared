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

export function poolEnabled(env: NodeJS.ProcessEnv): boolean {
  const v = env.RPC_POOL_ENABLED?.trim().toLowerCase();
  return v === "1" || v === "true";
}

function validUrl(raw: string, ws: boolean): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  const secure = ws ? u.protocol === "wss:" : u.protocol === "https:";
  const plain = ws ? u.protocol === "ws:" : u.protocol === "http:";
  return secure || (local && plain);
}

/** Parse RPC_PROVIDERS. Throws with a message that never contains a URL or key (a typo must fail at boot, not in an outage). */
export function loadPoolConfig(env: NodeJS.ProcessEnv): LoadedPoolConfig {
  const profile = (env.RPC_PROFILE?.trim() || "free") as "free" | "prod";
  if (profile !== "free" && profile !== "prod") throw new Error("RPC_PROFILE must be free or prod");
  const network = env.RPC_NETWORK?.trim();
  if (network !== "devnet" && network !== "mainnet") throw new Error("RPC_NETWORK must be devnet or mainnet");
  let raw: unknown;
  try {
    raw = JSON.parse(env.RPC_PROVIDERS ?? "[]");
  } catch {
    throw new Error("RPC_PROVIDERS is not valid JSON");
  }
  if (!Array.isArray(raw)) throw new Error("RPC_PROVIDERS must be a JSON array");
  const providers: ProviderSpec[] = [];
  const skipped: string[] = [];
  for (const [i, e] of (raw as PoolEntry[]).entries()) {
    if (!e || typeof e.id !== "string" || typeof e.urlEnv !== "string" || !Array.isArray(e.roles) || e.roles.length === 0)
      throw new Error(`RPC_PROVIDERS entry ${i} needs id, urlEnv and roles`);
    if (!/^[A-Z0-9_]+$/.test(e.urlEnv)) throw new Error(`RPC_PROVIDERS entry ${e.id}: urlEnv must be an env var NAME`);
    for (const r of e.roles) if (r !== "read" && r !== "send" && r !== "stream") throw new Error(`RPC_PROVIDERS entry ${e.id}: unknown role`);
    if (e.network !== network || (e.profiles && !e.profiles.includes(profile))) {
      skipped.push(e.id);
      continue;
    }
    const url = env[e.urlEnv]?.trim();
    if (!url) {
      skipped.push(e.id);
      continue;
    }
    if (!validUrl(url, false)) throw new Error(`RPC_PROVIDERS entry ${e.id}: URL must be https (http only for localhost); value withheld`);
    const wsRaw = e.wsUrlEnv ? env[e.wsUrlEnv]?.trim() : undefined;
    if (wsRaw && !validUrl(wsRaw, true)) throw new Error(`RPC_PROVIDERS entry ${e.id}: WS URL must be wss (ws only for localhost); value withheld`);
    providers.push({
      id: e.id,
      url,
      wsUrl: wsRaw || undefined,
      roles: e.roles,
      tier: e.tier,
      rps: e.rps,
      burst: e.burst,
      credits: e.credits,
      weight: e.weight,
    });
  }
  return { providers, skipped };
}

/** The flag gate: null unless RPC_POOL_ENABLED is on (callers then keep their current RPC path). Throws if enabled with no usable provider. */
export function createRpcPoolFromEnv(env: NodeJS.ProcessEnv = process.env, opts: RpcPoolOptions = {}): { pool: RpcPool; skipped: string[] } | null {
  if (!poolEnabled(env)) return null;
  const { providers, skipped } = loadPoolConfig(env);
  if (providers.length === 0) throw new Error("RPC_POOL_ENABLED is on but no provider in RPC_PROVIDERS is usable for this profile/network (check the env vars it names)");
  return { pool: new RpcPool(providers, opts), skipped };
}
