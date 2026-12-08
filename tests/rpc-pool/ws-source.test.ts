import { describe, expect, it } from "vitest";
import { StreamPool, PollingAccountSource, redactUrls, WebSocketAccountSource, createAccountStreamFromEnv, type AccountUpdate, type StreamSource, type WebSocketLike } from "../../src/rpc-pool/index.js";
import { sleep } from "./helpers.js";

type L = (ev: { data?: unknown }) => void;
class FakeWs implements WebSocketLike {
  readyState = 0;
  sent: Array<{ id: number; method: string; params: unknown[] }> = [];
  private ls: Record<string, L[]> = {};
  constructor(readonly url: string, private readonly reject = false) { setTimeout(() => { this.readyState = 1; this.emit("open"); }, 1); }
  addEventListener(t: string, fn: L) { (this.ls[t] ??= []).push(fn); }
  emit(t: string, data?: unknown) { for (const f of this.ls[t] ?? []) f({ data }); }
  send(d: string) {
    const m = JSON.parse(d);
    this.sent.push(m);
    setTimeout(() => this.emit("message", JSON.stringify(this.reject ? { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } } : { jsonrpc: "2.0", id: m.id, result: 100 + m.id })), 1);
  }
  close() { this.readyState = 3; this.emit("close"); }
  notify(sub: number, slot: number, data: string) { this.emit("message", JSON.stringify({ jsonrpc: "2.0", method: "accountNotification", params: { subscription: sub, result: { context: { slot }, value: { data: [data, "base64"] } } } })); }
  slot() { this.emit("message", JSON.stringify({ jsonrpc: "2.0", method: "slotNotification", params: { subscription: 999, result: { slot: 1 } } })); }
}

describe("WebSocketAccountSource", () => {
  it("subscribes every key plus a slot heartbeat, resolves after the acks, and delivers updates by subscription id", async () => {
    let ws!: FakeWs;
    const src = new WebSocketAccountSource("pub", "wss://x.example/KEY123", { factory: (u) => (ws = new FakeWs(u)) });
    const got: AccountUpdate[] = [];
    const stop = await src.start(["K1", "K2"], (u) => got.push(u), () => undefined);
    expect(ws.sent.map((m) => m.method)).toEqual(["accountSubscribe", "accountSubscribe", "slotSubscribe"]);
    expect(ws.sent[0]!.params[1]).toEqual({ encoding: "base64", commitment: "processed" });
    ws.notify(102, 77, "QUJD"); // id 2 -> K2
    expect(got).toEqual([{ pubkey: "K2", slot: 77, data: "QUJD", source: "pub" }]);
    await stop();
  });

  it("a rejected subscription fails start() without leaking the URL", async () => {
    const src = new WebSocketAccountSource("pub", "wss://x.example/SECRETKEY999", { factory: (u) => new FakeWs(u, true) });
    await expect(src.start(["K1"], () => undefined, () => undefined)).rejects.toThrow(/subscribe rejected/);
    await expect(src.start(["K1"], () => undefined, () => undefined)).rejects.not.toThrow(/SECRETKEY999/);
  });

  it("a socket that closes after start reports through onError", async () => {
    let ws!: FakeWs;
    const errs: Error[] = [];
    await new WebSocketAccountSource("pub", "wss://x", { factory: (u) => (ws = new FakeWs(u)) }).start(["K1"], () => undefined, (e) => errs.push(e));
    ws.emit("close");
    expect(errs[0]!.message).toMatch(/socket closed/);
  });

  it("slot heartbeat keeps a QUIET market on the preferred source; without it the pool fails over", async () => {
    for (const heartbeat of [true, false]) {
      let ws!: FakeWs;
      const a = new WebSocketAccountSource("a", "wss://a", { factory: (u) => (ws = new FakeWs(u)), slotHeartbeat: heartbeat, heartbeatEveryMs: 0 });
      const b: StreamSource = { id: "b", kind: "poll", start: async () => () => undefined };
      const pool = new StreamPool([a, b], { staleMs: 120 });
      const stop = await pool.start(["K1"], () => undefined);
      const beat = setInterval(() => ws.slot(), 20);
      await sleep(400);
      clearInterval(beat);
      if (heartbeat) expect({ id: pool.activeSource()?.id, switches: pool.switches }).toEqual({ id: "a", switches: 0 });
      else expect(pool.switches).toBeGreaterThan(0);
      await stop();
    }
  });
});

describe("createAccountStreamFromEnv", () => {
  const providers = JSON.stringify([
    { id: "solana-public", network: "mainnet", profiles: ["free"], roles: ["read", "stream"], urlEnv: "U1", wsUrlEnv: "W1" },
    { id: "publicnode", network: "mainnet", profiles: ["free"], roles: ["read", "stream"], urlEnv: "U2", wsUrlEnv: "W2" },
    { id: "helius-biz", network: "mainnet", profiles: ["prod"], roles: ["read", "stream"], urlEnv: "U3", wsUrlEnv: "W3" },
  ]);
  const env = { RPC_NETWORK: "mainnet", RPC_PROVIDERS: providers, U1: "https://a.example", W1: "wss://a.example", U2: "https://b.example", W2: "wss://b.example", U3: "https://c.example/K", W3: "wss://c.example/K" } as unknown as NodeJS.ProcessEnv;
  it("free profile: the free WS providers in list order; prod: the paid one (config-only switch)", () => {
    expect(createAccountStreamFromEnv(env).sources).toEqual(["solana-public", "publicnode"]);
    expect(createAccountStreamFromEnv({ ...env, RPC_PROFILE: "prod" } as NodeJS.ProcessEnv).sources).toEqual(["helius-biz"]);
  });
  it("no stream provider and no pool is a boot error", () => {
    expect(() => createAccountStreamFromEnv({ ...env, W1: "", W2: "" } as unknown as NodeJS.ProcessEnv)).toThrow(/no stream source/);
  });
});

/** Scripted source: starts, fails on demand, records stops. */
class Scripted implements StreamSource {
  readonly kind = "ws" as const;
  starts = 0;
  stops = 0;
  onErr: ((e: Error) => void) | null = null;
  constructor(readonly id: string, private readonly opts: { failStart?: boolean; startDelayMs?: number } = {}) {}
  async start(_k: readonly string[], _u: (u: AccountUpdate) => void, onError: (e: Error) => void): Promise<() => void> {
    this.starts++;
    this.onErr = onError; // sources hand their error callback over before start resolves
    if (this.opts.startDelayMs) await sleep(this.opts.startDelayMs);
    if (this.opts.failStart) throw new Error(`stream ${this.id}: down`);
    return () => { this.stops++; };
  }
}

describe("StreamPool failover robustness (review #38)", () => {
  it("B1: the polling last resort stays active on a quiet market", async () => {
    const ws = new Scripted("ws", { failStart: true });
    const rpc = { read: async <T>() => ({ context: { slot: 10 }, value: [{ data: ["AAAA", "base64"] }] }) as T };
    const poll = new PollingAccountSource("poll", rpc, 30);
    const pool = new StreamPool([ws, poll], { staleMs: 100, retryAfterMs: 2000 });
    const stop = await pool.start(["K1"], () => undefined);
    await sleep(700); // several staleMs; before the fix the pool sat at no source most of the time
    expect(pool.activeSource()?.id).toBe("poll");
    await stop();
  });

  it("N1: a throwing onSourceError hook does not block failover", async () => {
    const a = new Scripted("a");
    const b = new Scripted("b");
    const pool = new StreamPool([a, b], { staleMs: 60, retryAfterMs: 10_000, onSourceError: () => { throw new Error("hook threw"); } });
    const stop = await pool.start(["K1"], () => undefined);
    expect(pool.activeSource()?.id).toBe("a");
    a.onErr!(new Error("x"));
    await sleep(30);
    expect(pool.activeSource()?.id).toBe("b");
    await stop();
  });

  it("N2: stop() while a failover start is in flight stops the newly started source (no leak)", async () => {
    const a = new Scripted("a");
    const b = new Scripted("b", { startDelayMs: 80 });
    const pool = new StreamPool([a, b], { staleMs: 1000, retryAfterMs: 10_000 });
    const stop = await pool.start(["K1"], () => undefined);
    a.onErr!(new Error("down")); // starts switching to b (slow)
    await sleep(20);
    await stop(); // pool stopped while b.start is pending
    await sleep(150);
    expect(b.starts).toBe(1);
    expect(b.stops).toBe(1);
    expect(pool.activeSource()).toBeNull();
  });

  it("N3: a source error raised during a switch is not lost", async () => {
    const a = new Scripted("a");
    const b = new Scripted("b", { startDelayMs: 60 });
    const c = new Scripted("c");
    const pool = new StreamPool([a, b, c], { staleMs: 5000, retryAfterMs: 10_000 });
    const stop = await pool.start(["K1"], () => undefined);
    a.onErr!(new Error("down")); // switching to b
    await sleep(15);
    b.onErr?.(new Error("b died during its own start"));
    await sleep(250);
    expect(pool.activeSource()?.id).toBe("c");
    await stop();
  });

  it("N4: URLs (which may carry keys) are redacted before the hook sees them", () => {
    expect(redactUrls("start failed: Invalid URL: wss://rpc.example/?api-key=SECRET")).toBe("start failed: Invalid URL: <url>");
  });

});

describe("WebSocketAccountSource error reporting (review #38)", () => {
  it("N3: error followed by close after start is reported once", async () => {
    let ws!: FakeWs;
    const src = new WebSocketAccountSource("pub", "wss://x.example", { factory: (u) => (ws = new FakeWs(u)) });
    let errs = 0;
    await src.start(["K1"], () => undefined, () => { errs++; });
    ws.emit("error");
    ws.close();
    expect(errs).toBe(1);
  });

  it("N4: a factory that throws an error containing the URL does not leak it", async () => {
    const src = new WebSocketAccountSource("pub", "wss://x.example/?api-key=SECRET", { factory: (u) => { throw new Error(`Invalid URL: ${u}`); } });
    await expect(src.start(["K1"], () => undefined, () => undefined)).rejects.toThrow(/^stream pub: connect failed$/);
  });
});

describe("StreamPool stop (re-review #38 R1/R2)", () => {
  it("R1: start -> stop -> start -> stop really stops the second run", async () => {
    const a = new Scripted("a");
    const pool = new StreamPool([a], { staleMs: 200 });
    const s1 = await pool.start(["K1"], () => undefined);
    await s1();
    const s2 = await pool.start(["K1"], () => undefined);
    await s2();
    await sleep(500);
    expect(a.starts).toBe(2);
    expect(a.stops).toBe(2);
    expect(pool.activeSource()).toBeNull();
  });

  it("R2: await stop() waits for an in-flight source start to be torn down", async () => {
    const a = new Scripted("a");
    const b = new Scripted("b", { startDelayMs: 80 });
    const pool = new StreamPool([a, b], { staleMs: 1000, retryAfterMs: 10_000 });
    const stop = await pool.start(["K1"], () => undefined);
    a.onErr!(new Error("down"));
    await sleep(20);
    await stop();
    expect(b.stops).toBe(1);
  });
});
