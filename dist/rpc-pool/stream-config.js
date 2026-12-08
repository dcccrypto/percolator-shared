import { loadPoolConfig } from "./config.js";
import { PollingAccountSource, StreamPool } from "./stream.js";
import { WebSocketAccountSource } from "./ws-source.js";
export function createAccountStreamFromEnv(env, o = {}) {
    const { providers } = loadPoolConfig(env);
    const sources = [...(o.extraSources ?? [])];
    for (const p of providers) {
        if (!p.roles.includes("stream") || !p.wsUrl)
            continue;
        sources.push(new WebSocketAccountSource(p.id, p.wsUrl, o));
    }
    const pool = o.pool;
    if (pool)
        sources.push(new PollingAccountSource("poll", pool, o.pollMs ?? 2000));
    if (sources.length === 0)
        throw new Error("no stream source: no provider has the stream role with a WS URL, and no read pool was given");
    const resync = pool
        ? async (keys) => {
            const out = [];
            for (let i = 0; i < keys.length; i += 100) {
                const chunk = keys.slice(i, i + 100);
                const r = await pool.read("getMultipleAccounts", [chunk, { encoding: "base64", commitment: "confirmed" }], { maxStaleSlots: o.resyncMaxStaleSlots ?? 10 });
                r.value.forEach((a, j) => {
                    if (a)
                        out.push({ pubkey: chunk[j], slot: r.context.slot, data: a.data[0], source: "resync" });
                });
            }
            return out;
        }
        : undefined;
    return { stream: new StreamPool(sources, { ...(o.streamPool ?? {}), ...(resync ? { resync } : {}) }), sources: sources.map((s) => s.id) };
}
