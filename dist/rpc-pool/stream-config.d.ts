import type { RpcPool } from "./pool.js";
import { StreamPool, type StreamPoolOptions, type StreamSource } from "./stream.js";
import { type WebSocketAccountSourceOptions } from "./ws-source.js";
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
export declare function createAccountStreamFromEnv(env: NodeJS.ProcessEnv, o?: AccountStreamFromEnvOptions): {
    stream: StreamPool;
    sources: string[];
};
