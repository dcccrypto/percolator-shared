import { describe, expect, it } from "vitest";
import { createRpcPoolFromEnv, loadPoolConfig, poolEnabled, PollingAccountSource, StreamPool, type AccountUpdate, type StreamSource } from "../../src/rpc-pool/index.js";
import { fakeFetch, json } from "./helpers.js";
import { RpcPool } from "../../src/rpc-pool/index.js";

const PROVIDERS = JSON.stringify([
  { id: "solana-public", network: "devnet", profiles: ["free", "prod"], roles: ["read", "send"], urlEnv: "RPC_SOLANA_PUBLIC_DEVNET", rps: 8, tier: "free" },
  { id: "helius-free", network: "devnet", profiles: ["free"], roles: ["read", "send", "stream"], urlEnv: "RPC_HELIUS_DEVNET", wsUrlEnv: "RPC_HELIUS_DEVNET_WS", rps: 10, tier: "free", credits: { period: "month", limit: 1_000_000 } },
  { id: "helius-business", network: "mainnet", profiles: ["prod"], roles: ["read", "send", "stream"], urlEnv: "RPC_HELIUS_MAINNET", rps: 200, tier: "paid" },
  { id: "triton", network: "mainnet", profiles: ["prod"], roles: ["read", "send"], urlEnv: "RPC_TRITON_MAINNET", tier: "paid" },
]);
const base = { RPC_POOL_ENABLED: "1", RPC_NETWORK: "devnet", RPC_PROVIDERS: PROVIDERS, RPC_SOLANA_PUBLIC_DEVNET: "https://api.devnet.solana.com", RPC_HELIUS_DEVNET: "https://devnet.example/?api-key=SECRET123456" } as unknown as NodeJS.ProcessEnv;

describe("pool config (flagged, keys by env-var name)", () => {
  it("flag off: nothing is created and callers keep their current RPC path", () => {
    expect(poolEnabled({} as NodeJS.ProcessEnv)).toBe(false);
    expect(createRpcPoolFromEnv({ ...base, RPC_POOL_ENABLED: "0" })).toBeNull();
    expect(createRpcPoolFromEnv({} as NodeJS.ProcessEnv)).toBeNull();
    expect(poolEnabled({ RPC_POOL_ENABLED: "TRUE" } as unknown as NodeJS.ProcessEnv)).toBe(true);
  });

  it("free profile on devnet picks the devnet entries whose env var exists; the rest are skipped", () => {
    const { providers, skipped } = loadPoolConfig(base);
    expect(providers.map((p) => p.id)).toEqual(["solana-public", "helius-free"]);
    expect(skipped).toEqual(["helius-business", "triton"]);
    expect(providers[1]!.credits).toEqual({ period: "month", limit: 1_000_000 });
  });

  it("same list, same code: the prod profile on mainnet switches to the paid providers by config only", () => {
    const env = { ...base, RPC_PROFILE: "prod", RPC_NETWORK: "mainnet", RPC_HELIUS_MAINNET: "https://m.example/KEYMAIN123456", RPC_TRITON_MAINNET: "https://t.example/KEYTRIT123456" } as unknown as NodeJS.ProcessEnv;
    expect(loadPoolConfig(env).providers.map((p) => p.id)).toEqual(["helius-business", "triton"]);
    const made = createRpcPoolFromEnv(env)!;
    expect(made.pool.snapshot().map((s) => s.tier)).toEqual(["paid", "paid"]);
  });

  it("an entry whose env var is unset is skipped, never an error; enabling with nothing usable throws", () => {
    const env = { ...base, RPC_HELIUS_DEVNET: "" } as unknown as NodeJS.ProcessEnv;
    expect(loadPoolConfig(env).providers.map((p) => p.id)).toEqual(["solana-public"]);
    expect(() => createRpcPoolFromEnv({ ...base, RPC_SOLANA_PUBLIC_DEVNET: "", RPC_HELIUS_DEVNET: "" } as unknown as NodeJS.ProcessEnv)).toThrow(/no provider/);
  });

  it("rejects bad config at boot with messages that never contain a URL or key", () => {
    const secretUrl = "http://evil.example/KEYLEAK987654";
    const env = { ...base, RPC_HELIUS_DEVNET: secretUrl } as unknown as NodeJS.ProcessEnv;
    expect(() => loadPoolConfig(env)).toThrow(/https/);
    try {
      loadPoolConfig(env);
    } catch (e) {
      expect(String((e as Error).message)).not.toMatch(/KEYLEAK987654|evil\.example/);
    }
    expect(() => loadPoolConfig({ ...base, RPC_PROVIDERS: "{" } as unknown as NodeJS.ProcessEnv)).toThrow(/JSON/);
    expect(() => loadPoolConfig({ ...base, RPC_NETWORK: "testnet" } as unknown as NodeJS.ProcessEnv)).toThrow(/RPC_NETWORK/);
    expect(() => loadPoolConfig({ ...base, RPC_PROVIDERS: JSON.stringify([{ id: "x", network: "devnet", roles: ["read"], urlEnv: "https://inline.example/key" }]) } as unknown as NodeJS.ProcessEnv)).toThrow(/env var NAME/);
    expect(() => loadPoolConfig({ ...base, RPC_PROVIDERS: JSON.stringify([{ id: "x", network: "devnet", roles: ["root"], urlEnv: "RPC_X" }]) } as unknown as NodeJS.ProcessEnv)).toThrow(/role/);
  });

  it("http is allowed only for localhost (local validator)", () => {
    const env = { ...base, RPC_SOLANA_PUBLIC_DEVNET: "http://127.0.0.1:8899", RPC_HELIUS_DEVNET: "" } as unknown as NodeJS.ProcessEnv;
    expect(loadPoolConfig(env).providers[0]!.url).toBe("http://127.0.0.1:8899");
  });
});

// ------------------------------------------------------------------ stream pool
const tick = () => new Promise((r) => setImmediate(r));
function harness() {
  let t = 1_000_000;
  const intervals: Array<() => void> = [];
  const timers = {
    setTimeout: (fn: () => void) => { void fn; return 0; },
    clearTimeout: () => undefined,
    setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => undefined,
  };
  return { now: () => t, advance: (ms: number) => (t += ms), timers, runWatchdog: async () => { intervals.forEach((f) => f()); await tick(); await tick(); } };
}
function fakeSource(id: string, kind: "grpc" | "ws" | "poll", opts: { failStart?: boolean } = {}) {
  const s = { id, kind, started: 0, stopped: 0, emit: undefined as undefined | ((u: AccountUpdate) => void), fail: undefined as undefined | ((e: Error) => void),
    async start(_k: readonly string[], on: (u: AccountUpdate) => void, onErr: (e: Error) => void) {
      s.started++;
      if (opts.failStart) throw new Error("cannot start");
      s.emit = on; s.fail = onErr;
      return () => { s.stopped++; };
    } };
  return s as typeof s & StreamSource;
}
const upd = (pubkey: string, slot: number, data = "AA=="): AccountUpdate => ({ pubkey, slot, data, source: "" });

describe("StreamPool: gRPC → WS → poll with de-dup, watchdog and resync", () => {
  it("de-duplicates by (account, slot) and drops older slots", async () => {
    const h = harness();
    const g = fakeSource("grpc", "grpc");
    const got: AccountUpdate[] = [];
    await new StreamPool([g], { now: h.now, timers: h.timers }).start(["K1"], (u) => got.push(u));
    g.emit!(upd("K1", 10)); g.emit!(upd("K1", 10)); g.emit!(upd("K1", 9)); g.emit!(upd("K1", 11)); g.emit!(upd("K2", 1));
    expect(got.map((u) => `${u.pubkey}@${u.slot}`)).toEqual(["K1@10", "K1@11", "K2@1"]);
    expect(got[0]!.source).toBe("grpc");
  });

  it("silence from the active source fails over to the next, then resyncs so the gap is closed", async () => {
    const h = harness();
    const g = fakeSource("grpc", "grpc");
    const w = fakeSource("ws", "ws");
    const got: AccountUpdate[] = [];
    const pool = new StreamPool([g, w], { now: h.now, timers: h.timers, staleMs: 5000, resync: async () => [{ pubkey: "K1", slot: 50, data: "ZZ==", source: "resync" }] });
    await pool.start(["K1"], (u) => got.push(u));
    g.emit!(upd("K1", 10));
    h.advance(6000);
    await h.runWatchdog();
    expect(pool.activeSource()).toEqual({ id: "ws", kind: "ws" });
    expect(g.stopped).toBe(1);
    expect(got.at(-1)).toMatchObject({ pubkey: "K1", slot: 50, source: "resync" });
    expect(pool.switches).toBe(1);
  });

  it("a source error fails over at once; a source that cannot start is skipped", async () => {
    const h = harness();
    const dead = fakeSource("dead", "grpc", { failStart: true });
    const w = fakeSource("ws", "ws");
    const p = fakeSource("poll", "poll");
    const pool = new StreamPool([dead, w, p], { now: h.now, timers: h.timers });
    await pool.start(["K"], () => undefined);
    expect(pool.activeSource()!.id).toBe("ws");
    w.fail!(new Error("socket closed"));
    await tick(); await tick();
    expect(pool.activeSource()!.id).toBe("poll");
  });

  it("goes back up to the preferred source once its retry cool-off has passed", async () => {
    const h = harness();
    const g = fakeSource("grpc", "grpc");
    const w = fakeSource("ws", "ws");
    const pool = new StreamPool([g, w], { now: h.now, timers: h.timers, staleMs: 5000, retryAfterMs: 30_000 });
    await pool.start(["K"], () => undefined);
    g.fail!(new Error("stream reset"));
    await tick(); await tick();
    expect(pool.activeSource()!.id).toBe("ws");
    w.emit!(upd("K", 1));
    h.advance(10_000); w.emit!(upd("K", 2));
    await h.runWatchdog();
    expect(pool.activeSource()!.id).toBe("ws"); // still cooling off
    h.advance(25_000); w.emit!(upd("K", 3));
    await h.runWatchdog();
    expect(pool.activeSource()!.id).toBe("grpc");
    expect(g.started).toBe(2);
  });

  it("stop() stops the active source and the watchdog", async () => {
    const h = harness();
    const g = fakeSource("grpc", "grpc");
    const stop = await new StreamPool([g], { now: h.now, timers: h.timers }).start(["K"], () => undefined);
    await stop();
    expect(g.stopped).toBe(1);
  });
});

describe("PollingAccountSource", () => {
  it("emits an account only when its data changed", async () => {
    let data = "AA==";
    const f = fakeFetch({ "https://p.example/": () => json({ context: { slot: 7 }, value: [{ data: [data, "base64"] }, null] }) });
    const pool = new RpcPool([{ id: "p", url: "https://p.example/", roles: ["read"] }], { fetchImpl: f.impl });
    const got: AccountUpdate[] = [];
    const intervals: Array<() => void> = [];
    const src = new PollingAccountSource("poll", pool, 1000, { setInterval: (fn) => (intervals.push(fn), 1), clearInterval: () => undefined });
    const stop = await src.start(["K1", "K2"], (u) => got.push(u));
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toHaveLength(1);
    intervals[0]!(); await new Promise((r) => setTimeout(r, 20));
    expect(got).toHaveLength(1); // unchanged
    data = "BB==";
    intervals[0]!(); await new Promise((r) => setTimeout(r, 20));
    expect(got.map((g) => g.data)).toEqual(["AA==", "BB=="]);
    await stop();
  });
});
