import { describe, expect, it } from "vitest";
import { RpcPool, RpcPoolError, SendAmbiguousError, signatureOf, type ProviderSpec } from "../../src/rpc-pool/index.js";
import { A, B, C, fakeFetch, fakeTx, json, rpcErr, sleep, status } from "./helpers.js";

const spec = (id: string, url: string, extra: Partial<ProviderSpec> = {}): ProviderSpec => ({ id, url, roles: ["read", "send"], ...extra });
const fast = { hedgeFloorMs: 10, hedgeDefaultMs: 10, hedgeCapMs: 40, requestTimeoutMs: 300 };
const slot = (n: number) => json({ context: { slot: n }, value: 1 });

describe("scoring and probing", () => {
  it("probeAll seeds latency, then the faster provider is asked first", async () => {
    const f = fakeFetch({ [A]: async () => (await sleep(120), json(1000)), [B]: async () => (await sleep(1), json(1000)) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    const snap = await pool.probeAll();
    expect(snap.find((s) => s.id === "b")!.score).toBeGreaterThan(snap.find((s) => s.id === "a")!.score);
    f.calls.length = 0;
    await pool.read("getSlot", [{ commitment: "processed" }]);
    expect(f.urls()[0]).toBe(B);
  });
});

describe("hedged reads", () => {
  it("asks the second provider after the hedge delay, takes the first valid answer and aborts the loser (not counted as a failure)", async () => {
    const f = fakeFetch({ [A]: async () => (await sleep(150), json(1)), [B]: () => json(2) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    expect(await pool.read("getSlot")).toBe(2);
    await sleep(5);
    expect(f.calls.find((c) => c.url === A)!.aborted()).toBe(true);
    const snap = pool.snapshot();
    expect(snap.find((s) => s.id === "b")!.hedgeWins).toBe(1);
    expect(snap.find((s) => s.id === "a")!.errors).toBe(0);
  });

  it("a fast first provider is never hedged", async () => {
    const f = fakeFetch({ [A]: () => json(1), [B]: () => json(2) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    expect(await pool.read("getSlot")).toBe(1);
    await sleep(30);
    expect(f.urls()).toEqual([A]);
  });

  it("heavy scans (getProgramAccounts) are sequential, never hedged", async () => {
    const f = fakeFetch({ [A]: async () => (await sleep(60), json([1])), [B]: () => json([2]) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    expect(await pool.read("getProgramAccounts", ["prog"])).toEqual([1]);
    expect(f.urls()).toEqual([A]);
  });

  it("hedge:false disables hedging for a normal method", async () => {
    const f = fakeFetch({ [A]: async () => (await sleep(60), json(1)), [B]: () => json(2) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    expect(await pool.read("getSlot", [], { hedge: false })).toBe(1);
    expect(f.urls()).toEqual([A]);
  });

  it("read() refuses transactions: use send()", async () => {
    const pool = new RpcPool([spec("a", A)], { fetchImpl: fakeFetch({ [A]: () => json(1) }).impl });
    await expect(pool.read("sendTransaction", ["x"])).rejects.toMatchObject({ code: "request" });
  });
});

describe("failover, cooldown and Retry-After", () => {
  it("429 moves on in the same call, the refused provider cools, and Retry-After lengthens the cooldown", async () => {
    let t = 1_000_000;
    const f = fakeFetch({ [A]: () => status(429, { "retry-after": "120" }), [B]: () => json(5) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, now: () => t, ...fast });
    expect(await pool.read("getSlot")).toBe(5);
    expect(f.urls()).toEqual([A, B]);
    const a = pool.snapshot().find((s) => s.id === "a")!;
    expect(a.state).toBe("cooling");
    expect(a.rateLimited).toBe(1);
    expect(a.cooldownMsLeft).toBeGreaterThanOrEqual(120_000);
    f.calls.length = 0;
    await pool.read("getSlot");
    expect(f.urls()).toEqual([B]); // straight to the healthy one
    t += 121_000;
    expect(pool.snapshot().find((s) => s.id === "a")!.state).toBe("ok");
  });

  it("an ambiguous failure (5xx) cools only on the second strike inside the window", async () => {
    let t = 1_000_000;
    const f = fakeFetch({ [A]: () => status(503), [B]: () => json(5) });
    const pool = new RpcPool([spec("a", A, { weight: 1e6 }), spec("b", B)], { fetchImpl: f.impl, now: () => t, ...fast }); // weight keeps A first so it is struck twice
    await pool.read("getSlot");
    expect(pool.snapshot().find((s) => s.id === "a")!.state).not.toBe("cooling");
    t += 1000;
    await pool.read("getSlot");
    expect(pool.snapshot().find((s) => s.id === "a")!.state).toBe("cooling");
  });

  it("every provider rate limited → code rate_limited; every provider down → unavailable", async () => {
    const rl = fakeFetch({ [A]: () => status(429), [B]: () => status(429) });
    await expect(new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: rl.impl, ...fast }).read("getSlot")).rejects.toMatchObject({ code: "rate_limited" });
    const down = fakeFetch({ [A]: () => status(503), [B]: () => status(503) });
    await expect(new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: down.impl, ...fast }).read("getSlot")).rejects.toMatchObject({ code: "unavailable" });
  });

  it("method-not-found on one provider tries the next with no strike", async () => {
    const f = fakeFetch({ [A]: () => rpcErr(-32601, "Method not found"), [B]: () => json(9) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    expect(await pool.read("getRecentPrioritizationFees")).toBe(9);
    expect(pool.snapshot().find((s) => s.id === "a")!.errors).toBe(0);
  });

  it("when everything is cooling, the pool still tries (soonest-ready first) instead of failing fast", async () => {
    let t = 1_000_000;
    let aDown = true;
    const f = fakeFetch({ [A]: () => (aDown ? status(429, { "retry-after": "10" }) : json(1)), [B]: () => status(429, { "retry-after": "60" }) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, now: () => t, ...fast });
    await expect(pool.read("getSlot")).rejects.toBeInstanceOf(RpcPoolError);
    aDown = false;
    f.calls.length = 0;
    expect(await pool.read("getSlot")).toBe(1);
    expect(f.urls()[0]).toBe(A);
  });
});

describe("slot watermark: never serve the past", () => {
  it("rejects a result whose context slot is older than the best slot seen for that commitment", async () => {
    let aSlot = 1000;
    const f = fakeFetch({ [A]: () => slot(aSlot), [B]: () => slot(900) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    await pool.read("getMultipleAccounts", [[], { commitment: "confirmed" }]);
    aSlot = 950; // A now lags too: both are older than the watermark (1000) by more than 25 slots
    await expect(pool.read("getMultipleAccounts", [[], { commitment: "confirmed" }])).rejects.toMatchObject({ code: "stale" });
  });

  it("accepts a result inside an EXPLICIT tolerance and is per commitment", async () => {
    let aUp = true;
    const f = fakeFetch({ [A]: () => (aUp ? slot(1000) : status(503)), [B]: () => slot(990) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, maxStaleSlots: 25, ...fast });
    await pool.read("getMultipleAccounts", [[], { commitment: "processed" }]);
    aUp = false;
    expect((await pool.read<{ context: { slot: number } }>("getMultipleAccounts", [[], { commitment: "processed" }])).context.slot).toBe(990);
    // a different commitment has its own watermark: 990 is fine there
    expect((await pool.read<{ context: { slot: number } }>("getMultipleAccounts", [[], { commitment: "finalized" }])).context.slot).toBe(990);
  });

  it("maxStaleSlots: 0 is strict (price reads)", async () => {
    let aSlot = 1000;
    const f = fakeFetch({ [A]: () => slot(aSlot), [B]: () => slot(999) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    await pool.read("getMultipleAccounts", [[]]);
    aSlot = 998;
    await expect(pool.read("getMultipleAccounts", [[]], { maxStaleSlots: 0 })).rejects.toMatchObject({ code: "stale" });
  });

  it("a lagging node that is the only fast one cannot win a hedge", async () => {
    const f = fakeFetch({ [A]: async () => (await sleep(40), slot(1000)), [B]: () => slot(100) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    await pool.read("getMultipleAccounts", [[]], { hedge: false }); // watermark 1000 via A
    f.calls.length = 0;
    const r = await pool.read<{ context: { slot: number } }>("getMultipleAccounts", [[]]);
    expect(r.context.slot).toBe(1000);
  });
});

describe("request faults and secrecy", () => {
  it("a node's own refusal is the request's fault: no other provider tried, no cooldown, URL/key scrubbed from the message", async () => {
    const f = fakeFetch({ [A]: () => rpcErr(-32602, `bad params for ${A} and ${new URL(B).host} key KEYBBBB2222`), [B]: () => json(1) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    const err = (await pool.read("getAccountInfo", ["x"]).catch((e) => e)) as RpcPoolError;
    expect(err.code).toBe("request");
    expect(err.rpcCode).toBe(-32602);
    expect(err.message).not.toMatch(/KEYAAAA1111|KEYBBBB2222|a\.example|b\.example/);
    expect(f.urls()).toEqual([A]);
    expect(pool.snapshot().find((s) => s.id === "a")!.state).toBe("ok");
  });

  it("snapshot never contains a URL, host or key", async () => {
    const f = fakeFetch({ [A]: () => json(1), [B]: () => json(1) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    await pool.probeAll();
    expect(JSON.stringify(pool.snapshot())).not.toMatch(/KEYAAAA1111|KEYBBBB2222|example/);
  });

  it("an unknown provider id is not required; duplicates are rejected at construction", () => {
    expect(() => new RpcPool([spec("a", A), spec("a", B)])).toThrow(/duplicate/);
    expect(() => new RpcPool([])).toThrow();
  });
});

describe("per-provider budgets", () => {
  it("a local rps bucket skips a throttled provider without counting a failure", async () => {
    let t = 1_000_000;
    const f = fakeFetch({ [A]: () => json(1), [B]: () => json(2) });
    const pool = new RpcPool([spec("a", A, { rps: 1, burst: 1 }), spec("b", B)], { fetchImpl: f.impl, now: () => t, ...fast });
    expect(await pool.read("getSlot")).toBe(1);
    expect(await pool.read("getSlot")).toBe(2); // bucket empty: B answers
    expect(pool.snapshot().find((s) => s.id === "a")!.errors).toBe(0);
    t += 1500;
    f.calls.length = 0;
    await pool.read("getSlot");
    expect(f.urls()[0]).toBe(A); // refilled
  });

  it("demotes at 80% of the credit budget, skips at 100%, resets when the UTC window rolls", async () => {
    let t = Date.UTC(2026, 11, 8, 12);
    const f = fakeFetch({ [A]: () => json(1), [B]: () => json(2) });
    const pool = new RpcPool([spec("a", A, { credits: { period: "day", limit: 10 } }), spec("b", B)], { fetchImpl: f.impl, now: () => t, ...fast });
    for (let i = 0; i < 7; i++) await pool.read("getSlot");
    expect(pool.snapshot().find((s) => s.id === "a")!.state).toBe("ok");
    await pool.read("getSlot"); // 8th credit: now at 80%
    expect(pool.snapshot().find((s) => s.id === "a")!.state).toBe("demoted");
    f.calls.length = 0;
    await pool.read("getSlot");
    expect(f.urls()[0]).toBe(B); // demoted: others first
    for (let i = 0; i < 3; i++) await pool.read("getSlot", [], { maxAttempts: 1 });
    t += 0;
    f.calls.length = 0;
    // push A to 100%
    const poolA = new RpcPool([spec("a", A, { credits: { period: "day", limit: 2, costs: { getSlot: 2 } } })], { fetchImpl: f.impl, now: () => t, ...fast });
    await poolA.read("getSlot");
    expect(poolA.snapshot()[0]!.state).toBe("exhausted");
    await expect(poolA.read("getSlot")).rejects.toMatchObject({ code: "budget_exhausted" });
    t += 24 * 3600 * 1000;
    expect(await poolA.read("getSlot")).toBe(1);
  });

  it("per-method credit costs are honoured", async () => {
    const f = fakeFetch({ [A]: () => json([]) });
    const pool = new RpcPool([spec("a", A, { credits: { period: "month", limit: 100, defaultCost: 1, costs: { getProgramAccounts: 50 } } })], { fetchImpl: f.impl, now: () => Date.UTC(2026, 11, 8), ...fast });
    await pool.read("getProgramAccounts", ["p"]);
    expect(pool.snapshot()[0]!.creditsUsed).toBeCloseTo(0.5);
  });
});

describe("cluster check", () => {
  it("a provider on the wrong cluster is refused for the life of the pool", async () => {
    const f = fakeFetch({ [A]: () => json("GENESIS_OK"), [B]: () => json("OTHER_CLUSTER") });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    expect(await pool.verifyCluster("GENESIS_OK")).toEqual(["b"]);
    expect(pool.snapshot().find((s) => s.id === "b")!.state).toBe("refused");
    f.calls.length = 0;
    await pool.read("getSlot");
    await pool.read("getSlot");
    expect(f.urls().every((u) => u === A)).toBe(true);
  });
});

describe("send path (separate from reads)", () => {
  const send = (id: string, url: string): ProviderSpec => ({ id, url, roles: ["send"] });

  it("signatureOf reads the first signature; rejects unsigned/garbage", () => {
    const { raw, signature } = fakeTx(9);
    expect(signatureOf(raw)).toBe(signature);
    expect(signatureOf(Buffer.from(raw).toString("base64"))).toBe(signature);
    expect(() => signatureOf(new Uint8Array(10))).toThrow(RpcPoolError);
    expect(() => signatureOf(new Uint8Array(100))).toThrow(RpcPoolError); // zero signatures
  });

  it("broadcasts the same signed bytes to every send route at once; the first success wins; skipPreflight true, maxRetries 0", async () => {
    const { raw, signature } = fakeTx();
    const f = fakeFetch({ [A]: async () => (await sleep(30), json(signature)), [B]: () => json(signature) });
    const pool = new RpcPool([send("a", A), send("b", B), spec("r", C, { roles: ["read"] })], { fetchImpl: f.impl, ...fast });
    expect(await pool.send(raw)).toBe(signature);
    await sleep(40);
    expect(f.calls.map((c) => c.url).sort()).toEqual([A, B].sort());
    expect(f.calls.every((c) => c.method === "sendTransaction")).toBe(true);
    const cfg = f.calls[0]!.params[1] as Record<string, unknown>;
    expect(cfg).toMatchObject({ encoding: "base64", skipPreflight: true, maxRetries: 0 });
    expect(f.calls[0]!.params[0]).toBe(f.calls[1]!.params[0]); // identical bytes
  });

  it("one route refusing (429) does not stop another from landing it", async () => {
    const { raw, signature } = fakeTx();
    const f = fakeFetch({ [A]: () => status(429), [B]: () => json(signature) });
    const pool = new RpcPool([send("a", A), send("b", B)], { fetchImpl: f.impl, ...fast });
    expect(await pool.send(raw)).toBe(signature);
  });

  it("a node's explicit rejection is a definite 'request' error", async () => {
    const { raw } = fakeTx();
    const f = fakeFetch({ [A]: () => rpcErr(-32002, "Transaction simulation failed"), [B]: () => rpcErr(-32002, "Transaction simulation failed") });
    const pool = new RpcPool([send("a", A), send("b", B)], { fetchImpl: f.impl, ...fast });
    await expect(pool.send(raw)).rejects.toMatchObject({ code: "request", rpcCode: -32002 });
  });

  it("every route's outcome unknown → SendAmbiguousError carrying the signature (never a silent re-sign)", async () => {
    const { raw, signature } = fakeTx();
    const f = fakeFetch({ [A]: () => status(503), [B]: async () => (await sleep(400), json(signature)) });
    const pool = new RpcPool([send("a", A), send("b", B)], { fetchImpl: f.impl, ...fast, requestTimeoutMs: 50 });
    const err = (await pool.send(raw).catch((e) => e)) as SendAmbiguousError;
    expect(err).toBeInstanceOf(SendAmbiguousError);
    expect(err.signature).toBe(signature);
  });

  it("MIXED send outcome: one route node-rejected, another timed out → ambiguous with the signature (the other route may have forwarded it)", async () => {
    const { raw, signature } = fakeTx();
    const f = fakeFetch({ [A]: () => rpcErr(-32002, "Blockhash not found"), [B]: async () => (await sleep(400), json(signature)) });
    const pool = new RpcPool([send("a", A), send("b", B)], { fetchImpl: f.impl, ...fast, requestTimeoutMs: 50 });
    const err = (await pool.send(raw).catch((e) => e)) as SendAmbiguousError;
    expect(err).toBeInstanceOf(SendAmbiguousError);
    expect(err.signature).toBe(signature);
  });

  it("MIXED send outcome: one route node-rejected, another 5xx → ambiguous with the signature", async () => {
    const { raw, signature } = fakeTx();
    const f = fakeFetch({ [A]: () => rpcErr(-32002, "Blockhash not found"), [B]: () => status(503) });
    const err = (await new RpcPool([send("a", A), send("b", B)], { fetchImpl: f.impl, ...fast }).send(raw).catch((e) => e)) as SendAmbiguousError;
    expect(err).toBeInstanceOf(SendAmbiguousError);
    expect(err.signature).toBe(signature);
  });

  it("every route definite (node-rejected and 429) → request error that still carries the signature", async () => {
    const { raw, signature } = fakeTx();
    const f = fakeFetch({ [A]: () => rpcErr(-32002, "Blockhash not found"), [B]: () => status(429) });
    const err = (await new RpcPool([send("a", A), send("b", B)], { fetchImpl: f.impl, ...fast }).send(raw).catch((e) => e)) as RpcPoolError;
    expect(err).not.toBeInstanceOf(SendAmbiguousError);
    expect(err).toMatchObject({ code: "request", signature });
  });

  it("the default staleness tolerance is strict (0)", async () => {
    let aSlot = 1000;
    const f = fakeFetch({ [A]: () => slot(aSlot), [B]: () => slot(999) });
    const pool = new RpcPool([spec("a", A), spec("b", B)], { fetchImpl: f.impl, ...fast });
    await pool.read("getMultipleAccounts", [[]]);
    aSlot = 998;
    await expect(pool.read("getMultipleAccounts", [[]])).rejects.toMatchObject({ code: "stale" });
  });

  it("every route refused for rate → rate_limited (nothing was sent)", async () => {
    const { raw } = fakeTx();
    const f = fakeFetch({ [A]: () => status(429), [B]: () => status(429) });
    const pool = new RpcPool([send("a", A), send("b", B)], { fetchImpl: f.impl, ...fast });
    await expect(pool.send(raw)).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("read-only providers are never used for sends, and send-only providers never for reads", async () => {
    const { raw, signature } = fakeTx();
    const f = fakeFetch({ [A]: () => json(signature), [B]: () => json(77) });
    const pool = new RpcPool([send("s", A), spec("r", B, { roles: ["read"] })], { fetchImpl: f.impl, ...fast });
    await pool.send(raw);
    expect(await pool.read("getSlot")).toBe(77);
    expect(f.calls.filter((c) => c.method === "sendTransaction").map((c) => c.url)).toEqual([A]);
    expect(f.calls.filter((c) => c.method === "getSlot").map((c) => c.url)).toEqual([B]);
  });

  it("confirm() polls getSignatureStatuses through the read pool and honours the requested commitment", async () => {
    let n = 0;
    const f = fakeFetch({ [A]: () => json({ context: { slot: 5 }, value: [++n < 3 ? null : { slot: 5, err: null, confirmationStatus: n < 4 ? "processed" : "confirmed" }] }) });
    const pool = new RpcPool([spec("a", A)], { fetchImpl: f.impl, ...fast });
    const r = await pool.confirm("SIG", { commitment: "confirmed", pollMs: 5, timeoutMs: 5000 });
    expect(r.confirmationStatus).toBe("confirmed");
    expect(n).toBe(4);
    const failing = fakeFetch({ [A]: () => json({ context: { slot: 9 }, value: [{ slot: 9, err: { InstructionError: [0, "x"] }, confirmationStatus: "confirmed" }] }) });
    await expect(new RpcPool([spec("a", A)], { fetchImpl: failing.impl, ...fast }).confirm("SIG", { pollMs: 5 })).rejects.toMatchObject({ code: "request" });
  });
});
