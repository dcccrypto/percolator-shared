import { loadPoolConfig } from "./config.js";
import type { RpcPool } from "./pool.js";
import { PollingAccountSource, StreamPool, type AccountUpdate, type StreamPoolOptions, type StreamSource } from "./stream.js";
import { WebSocketAccountSource, type WebSocketAccountSourceOptions } from "./ws-source.js";

/**
 * Account stream from the same RPC_PROVIDERS config as the pool (keys by env-var NAME, never in config):
 * every provider with the "stream" role and a WS URL becomes a WebSocketAccountSource, in list order; when a read
 * pool is given, polling through it is the last resort and closes the gap after every switch (resync).
 * Paid gRPC sources slot in ahead of these by passing `extraSources` (the switch is config + wiring, not new logic).
 */
export interface AccountStreamFromEnvOptions extends WebSocketAccountSourceOptions {
  pool?: RpcPool;
  pollMs?: number;
  extraSources?: StreamSource[];
  streamPool?: Omit<StreamPoolOptions, "resync">;
  /** Slot tolerance for the gap-closing resync read (default 10). The pool's strict default rejects reads that race other reads by a slot. */
  resyncMaxStaleSlots?: number;
}

export function createAccountStreamFromEnv(env: NodeJS.ProcessEnv, o: AccountStreamFromEnvOptions = {}): { stream: StreamPool; sources: string[] } {
  const { providers } = loadPoolConfig(env);
  const sources: StreamSource[] = [...(o.extraSources ?? [])];
  for (const p of providers) {
    if (!p.roles.includes("stream") || !p.wsUrl) continue;
    sources.push(new WebSocketAccountSource(p.id, p.wsUrl, o));
  }
  const pool = o.pool;
  if (pool) sources.push(new PollingAccountSource("poll", pool, o.pollMs ?? 2000));
  if (sources.length === 0) throw new Error("no stream source: no provider has the stream role with a WS URL, and no read pool was given");
  const resync = pool
    ? async (keys: readonly string[]): Promise<AccountUpdate[]> => {
        const out: AccountUpdate[] = [];
        for (let i = 0; i < keys.length; i += 100) {
          const chunk = keys.slice(i, i + 100);
          const r = await pool.read<{ context: { slot: number }; value: Array<{ data: [string, string] } | null> }>(
            "getMultipleAccounts",
            [chunk, { encoding: "base64", commitment: "confirmed" }],
            { maxStaleSlots: o.resyncMaxStaleSlots ?? 10 },
          );
          r.value.forEach((a, j) => {
            if (a) out.push({ pubkey: chunk[j]!, slot: r.context.slot, data: a.data[0], source: "resync" });
          });
        }
        return out;
      }
    : undefined;
  return { stream: new StreamPool(sources, { ...(o.streamPool ?? {}), ...(resync ? { resync } : {}) }), sources: sources.map((s) => s.id) };
}
