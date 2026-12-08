import { describe, expect, it } from "vitest";
import { StreamPool, WebSocketAccountSource, createAccountStreamFromEnv, type AccountUpdate, type StreamSource, type WebSocketLike } from "../../src/rpc-pool/index.js";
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
