import bs58 from "bs58";
import { ProviderState, type CooldownPolicy } from "./health.js";
import {
  RpcPoolError,
  SendAmbiguousError,
  type PoolTimers,
  type ProviderSnapshot,
  type ProviderSpec,
  type RpcRole,
} from "./types.js";

export interface RpcPoolOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timers?: PoolTimers;
  /** Per-attempt timeout (default 8 s). */
  requestTimeoutMs?: number;
  /** A hedge (second provider) starts after the first provider's recent p95, clamped to [floor, cap]. Defaults 150 / 1000 ms. */
  hedgeFloorMs?: number;
  hedgeCapMs?: number;
  /** Hedge delay for a provider with no samples yet (default 250 ms). */
  hedgeDefaultMs?: number;
  /** A result whose context slot is more than this many slots behind the best slot seen (per commitment) is rejected. Default 0 (strict: never serve an older slot; raise it to tolerate some lag). */
  maxStaleSlots?: number;
  cooldown?: Partial<CooldownPolicy>;
  /** Most providers one read may touch (default 3). */
  maxAttempts?: number;
}

export interface ReadOptions {
  /** Default true. Never hedged regardless: heavy scans and mutating methods. */
  hedge?: boolean;
  maxAttempts?: number;
  /** Override the stale-slot tolerance for this call. 0 = never accept a result older than the best slot seen (price reads). */
  maxStaleSlots?: number;
}

export interface SendOptions {
  skipPreflight?: boolean;
  /** Broadcast to at most this many send routes at once (default 3). */
  maxRoutes?: number;
  preflightCommitment?: "processed" | "confirmed" | "finalized";
}

/** Methods never hedged: expensive for the provider, and a hedge doubles the bill. */
export const HEAVY_METHODS: ReadonlySet<string> = new Set([
  "getProgramAccounts",
  "getTokenLargestAccounts",
  "getLargestAccounts",
  "getSupply",
  "getBlock",
  "getSignaturesForAddress",
  "getTokenAccountsByOwner",
  "getTokenAccountsByDelegate",
]);
/** Methods that change state: `read()` refuses them, use `send()`. */
const MUTATING = new Set(["sendTransaction", "requestAirdrop", "sendRawTransaction"]);

const QUOTA_CODES = new Set([-32429]);
const UNHEALTHY_CODE = -32005;
const INTERNAL_CODE = -32603;
const METHOD_NOT_FOUND = -32601;

class Cancelled extends Error {}
class Throttled extends Error {}
class AttemptFailed extends Error {
  constructor(
    readonly rateLimited: boolean,
    readonly stale: boolean,
    /** The node answered with a JSON-RPC error (so a send was definitely not processed). */
    readonly nodeRejected = false,
    readonly rpcCode?: number,
    readonly rpcMessage?: string,
  ) {
    super("attempt failed");
  }
}

const defaultTimers: PoolTimers = {
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function retryAfterMs(res: Response, now: number): number {
  const v = res.headers.get("retry-after");
  if (!v) return 0;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(v);
  return Number.isFinite(d) ? Math.max(0, d - now) : 0;
}

function commitmentOf(params: unknown[]): string {
  for (const p of params) {
    if (p && typeof p === "object" && "commitment" in p) {
      const c = (p as { commitment?: unknown }).commitment;
      if (typeof c === "string") return c;
    }
  }
  return "default";
}

function slotOf(method: string, result: unknown): number | null {
  if (result && typeof result === "object") {
    const ctx = (result as { context?: { slot?: unknown } }).context;
    if (ctx && typeof ctx.slot === "number") return ctx.slot;
  }
  if (method === "getSlot" && typeof result === "number") return result;
  return null;
}

/** First signature of a serialized transaction (what `sendTransaction` will return), base58. */
export function signatureOf(raw: Uint8Array | string): string {
  const bytes = typeof raw === "string" ? Uint8Array.from(Buffer.from(raw, "base64")) : raw;
  if (bytes.length < 65 || bytes[0] === 0 || bytes[0]! >= 128) throw new RpcPoolError("request", "not a signed transaction");
  return bs58.encode(bytes.slice(1, 65));
}

/**
 * Provider-agnostic RPC pool: scored selection, hedged reads with a slot watermark, per-provider rate/credit budgets, and
 * separate read / send paths. Nothing here knows a provider's name; behaviour comes from the {@link ProviderSpec} list.
 * Errors are generic: no URL, host or key ever appears in a message, a snapshot or a log line from this module.
 */
export class RpcPool {
  private readonly providers: ProviderState[];
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timers: PoolTimers;
  private readonly requestTimeoutMs: number;
  private readonly hedgeFloorMs: number;
  private readonly hedgeCapMs: number;
  private readonly hedgeDefaultMs: number;
  private readonly maxStaleSlots: number;
  private readonly cd: CooldownPolicy;
  private readonly maxAttempts: number;
  private readonly watermark = new Map<string, number>();
  private seq = 0;

  constructor(specs: readonly ProviderSpec[], opts: RpcPoolOptions = {}) {
    if (specs.length === 0) throw new Error("RpcPool needs at least one provider");
    const ids = new Set<string>();
    for (const s of specs) {
      if (ids.has(s.id)) throw new Error(`duplicate provider id ${s.id}`);
      ids.add(s.id);
    }
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.timers = opts.timers ?? defaultTimers;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 8000;
    this.hedgeFloorMs = opts.hedgeFloorMs ?? 150;
    this.hedgeCapMs = opts.hedgeCapMs ?? 1000;
    this.hedgeDefaultMs = opts.hedgeDefaultMs ?? 250;
    this.maxStaleSlots = opts.maxStaleSlots ?? 0; // strict by default: never serve a slot older than the watermark
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.cd = { baseMs: 30_000, maxMs: 300_000, strikeWindowMs: 60_000, ...opts.cooldown };
    const t0 = this.now();
    this.providers = specs.map((s) => new ProviderState(s, t0));
  }

  /** Redacted per-provider view for /health and metrics (ids only: no URL, host or key). */
  snapshot(): ProviderSnapshot[] {
    const now = this.now();
    return this.providers.map((p) => p.snapshot(now));
  }

  // ---------------------------------------------------------------- selection

  private candidates(role: RpcRole): ProviderState[] {
    const now = this.now();
    const withRole = this.providers.filter((p) => p.hasRole(role) && !p.refused);
    if (withRole.length === 0) throw new RpcPoolError("unavailable", `no ${role} provider configured`);
    const usable = withRole.filter((p) => !p.exhausted(now));
    if (usable.length === 0) throw new RpcPoolError("budget_exhausted", `every ${role} provider has used its credit budget`);
    const ready = usable.filter((p) => !p.isCooling(now));
    // Everything cooling: try them anyway, soonest-ready first (a degraded pool beats a dead one).
    const pick = ready.length > 0 ? ready : [...usable].sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    const index = new Map(this.providers.map((p, i) => [p, i] as const));
    return [...pick].sort((a, b) => {
      const da = a.demoted(now) ? 1 : 0;
      const db = b.demoted(now) ? 1 : 0;
      if (da !== db) return da - db;
      const ds = b.score() - a.score();
      return ds !== 0 ? ds : index.get(a)! - index.get(b)!;
    });
  }

  // ------------------------------------------------------------------ attempt

  private async attempt(p: ProviderState, method: string, params: unknown[], signal: AbortSignal, maxStale: number): Promise<unknown> {
    if (signal.aborted) throw new Cancelled();
    const tNow = this.now();
    if (p.bucket && !p.bucket.tryTake(tNow)) throw new Throttled();
    p.credits?.add(method, tNow);

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = this.timers.setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, this.requestTimeoutMs);
    const t0 = this.now();
    const fail = (definite: boolean, extra: { rateLimited?: boolean; retryAfterMs?: number } = {}, stale = false): AttemptFailed => {
      p.recordFailure(this.now(), { definite, ...extra }, this.cd);
      return new AttemptFailed(!!extra.rateLimited, stale);
    };
    try {
      let res: Response;
      let text: string;
      try {
        res = await this.fetchImpl(p.spec.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...(p.spec.headers ?? {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++this.seq, method, params }),
          signal: ac.signal,
          redirect: "error",
        });
        text = await res.text();
      } catch {
        if (signal.aborted && !timedOut) throw new Cancelled();
        throw fail(false); // timeout or network error: ambiguous
      }
      if (res.status === 429) throw fail(true, { rateLimited: true, retryAfterMs: retryAfterMs(res, this.now()) });
      if (res.status === 401 || res.status === 403) throw fail(true);
      if (res.status === 408 || res.status >= 500) throw fail(false);
      if (res.status < 200 || res.status >= 300) throw fail(true);
      let body: { result?: unknown; error?: { code?: number; message?: string } };
      try {
        body = JSON.parse(text);
      } catch {
        throw fail(true); // non-JSON 2xx
      }
      if (body && body.error) {
        const code = body.error.code;
        if (code !== undefined && QUOTA_CODES.has(code)) throw fail(true, { rateLimited: true });
        if (code === UNHEALTHY_CODE) throw fail(true);
        if (code === INTERNAL_CODE) throw fail(false);
        if (code === METHOD_NOT_FOUND) throw new AttemptFailed(false, false); // this provider lacks the method: try the next, no strike
        // The node understood and refused the request itself (bad params, simulation failed...): the request's own fault.
        p.recordSuccess(this.now() - t0);
        throw new AttemptFailed(false, false, true, code, this.scrub(String(body.error.message ?? "rpc error")));
      }
      const result = body?.result;
      const key = commitmentOf(params);
      const slot = slotOf(method, result);
      if (slot !== null) {
        const wm = this.watermark.get(key) ?? 0;
        if (slot + maxStale < wm) throw fail(false, {}, true); // a node serving the past: never accept it
        if (slot > wm) this.watermark.set(key, slot);
      }
      p.recordSuccess(this.now() - t0);
      return result;
    } finally {
      this.timers.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  private scrub(text: string): string {
    let out = text;
    for (const p of this.providers) {
      for (const secret of [p.spec.url, p.spec.wsUrl]) {
        if (!secret) continue;
        out = out.split(secret).join("[upstream]");
        try {
          const u = new URL(secret);
          out = out.split(u.host).join("[upstream]");
          for (const [, v] of u.searchParams) if (v.length >= 4) out = out.split(v).join("[redacted]");
          const last = u.pathname.split("/").filter(Boolean).pop();
          if (last && last.length >= 8) out = out.split(last).join("[redacted]");
        } catch {
          /* not a URL */
        }
      }
    }
    return out.slice(0, 300);
  }

  private finalError(failures: AttemptFailed[], throttled: number): RpcPoolError {
    if (failures.length > 0 && failures.every((f) => f.stale)) return new RpcPoolError("stale", "every provider answered with an older slot than already seen");
    if (failures.length + throttled > 0 && failures.every((f) => f.rateLimited)) return new RpcPoolError("rate_limited", "every provider is rate limited");
    return new RpcPoolError("unavailable", "no provider could serve the request");
  }

  // --------------------------------------------------------------------- read

  /**
   * Idempotent read. Asks the best-scored provider; when it has not answered within its recent p95 (clamped), asks the
   * next and takes the first valid answer, aborting the other. Heavy scans are sequential, never hedged. A result older
   * than the best slot already seen for that commitment is rejected, so a faster-but-stale node can never win.
   */
  async read<T = unknown>(method: string, params: unknown[] = [], o: ReadOptions = {}): Promise<T> {
    if (MUTATING.has(method)) throw new RpcPoolError("request", "use send() for transactions");
    const cands = this.candidates("read");
    const hedge = (o.hedge ?? true) && !HEAVY_METHODS.has(method);
    const maxAttempts = Math.min(cands.length, o.maxAttempts ?? this.maxAttempts);
    const maxStale = o.maxStaleSlots ?? this.maxStaleSlots;
    const first = cands[0]!;
    const hedgeMs = Math.min(this.hedgeCapMs, Math.max(this.hedgeFloorMs, first.p95() ?? this.hedgeDefaultMs));

    return new Promise<T>((resolve, reject) => {
      let started = 0;
      let inflight = 0;
      let settled = false;
      let throttled = 0;
      let timer: unknown = null;
      const failures: AttemptFailed[] = [];
      const ctrls: AbortController[] = [];
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== null) this.timers.clearTimeout(timer);
        for (const c of ctrls) c.abort();
        fn();
      };
      const startNext = (): boolean => {
        if (settled || started >= maxAttempts) return false;
        const p = cands[started++]!;
        const ac = new AbortController();
        ctrls.push(ac);
        inflight++;
        const hedged = started > 1;
        this.attempt(p, method, params, ac.signal, maxStale).then(
          (result) => {
            inflight--;
            if (hedged) p.hedgeWins++;
            finish(() => resolve(result as T));
          },
          (err: unknown) => {
            inflight--;
            if (settled || err instanceof Cancelled) return;
            if (err instanceof Throttled) throttled++;
            else if (err instanceof AttemptFailed) {
              if (err.nodeRejected) return finish(() => reject(new RpcPoolError("request", err.rpcMessage ?? "rpc error", err.rpcCode)));
              failures.push(err);
            } else failures.push(new AttemptFailed(false, false));
            if (!startNext() && inflight === 0) finish(() => reject(this.finalError(failures, throttled)));
          },
        );
        return true;
      };
      const scheduleHedge = () => {
        if (!hedge || settled || started >= maxAttempts) return;
        timer = this.timers.setTimeout(() => {
          timer = null;
          if (!settled && startNext()) scheduleHedge();
        }, hedgeMs);
      };
      startNext();
      scheduleHedge();
    });
  }

  /** Seed latency scores: one cheap `getSlot` to every read provider at once. Returns the snapshot. */
  async probeAll(): Promise<ProviderSnapshot[]> {
    const ac = new AbortController();
    await Promise.allSettled(this.providers.filter((p) => p.hasRole("read") && !p.refused).map((p) => this.attempt(p, "getSlot", [{ commitment: "processed" }], ac.signal, Number.MAX_SAFE_INTEGER)));
    return this.snapshot();
  }

  /** Refuse (for the life of the process) any provider whose genesis hash differs from `expected`. Returns refused ids. */
  async verifyCluster(expectedGenesis: string): Promise<string[]> {
    const refused: string[] = [];
    await Promise.all(
      this.providers.map(async (p) => {
        try {
          const g = await this.attempt(p, "getGenesisHash", [], new AbortController().signal, Number.MAX_SAFE_INTEGER);
          if (g !== expectedGenesis) {
            p.refused = true;
            refused.push(p.id);
          }
        } catch {
          /* unreachable now: not proof of a wrong cluster */
        }
      }),
    );
    return refused;
  }

  // --------------------------------------------------------------------- send

  /**
   * Broadcast one already-signed transaction to several send routes at once and return the signature from the first that
   * accepts it. Solana de-duplicates by signature, so duplicates are safe. Does not re-sign, does not retry with a new
   * blockhash. A node's explicit rejection throws RpcPoolError("request"); if every route's outcome is unknown the
   * transaction may still land and {@link SendAmbiguousError} carries its signature.
   */
  async send(raw: Uint8Array | string, o: SendOptions = {}): Promise<string> {
    const signature = signatureOf(raw);
    const b64 = typeof raw === "string" ? raw : Buffer.from(raw).toString("base64");
    const routes = this.candidates("send").slice(0, o.maxRoutes ?? 3);
    const cfg: Record<string, unknown> = { encoding: "base64", skipPreflight: o.skipPreflight ?? true, maxRetries: 0 };
    if (o.preflightCommitment) cfg.preflightCommitment = o.preflightCommitment;
    const never = new AbortController().signal; // sends are never cancelled once started
    const results = await Promise.allSettled(routes.map((p) => this.attempt(p, "sendTransaction", [b64, cfg], never, Number.MAX_SAFE_INTEGER)));
    for (const r of results) if (r.status === "fulfilled" && typeof r.value === "string") return r.value;
    // A route's outcome is DEFINITE only if the node answered with a JSON-RPC error, the route was locally throttled, or it was refused
    // for rate (429). A timeout, reset, 5xx, or a route that settled in an unexpected way is AMBIGUOUS: the bytes may have been forwarded.
    const definite = (r: PromiseSettledResult<unknown>) =>
      r.status === "rejected" && (r.reason instanceof Throttled || (r.reason instanceof AttemptFailed && (r.reason.nodeRejected || r.reason.rateLimited)));
    if (!results.every(definite)) throw new SendAmbiguousError(signature);
    const rejected = results.flatMap((r) => (r.status === "rejected" && r.reason instanceof AttemptFailed ? [r.reason] : []));
    const node = rejected.find((f) => f.nodeRejected);
    // Definite and carries no signature: nothing was processed. The signature is attached anyway so the caller can look it up.
    if (node) throw new RpcPoolError("request", node.rpcMessage ?? "transaction rejected", node.rpcCode, signature);
    const throttledOnly = results.every((r) => r.status === "rejected" && r.reason instanceof Throttled);
    if (throttledOnly) throw new RpcPoolError("rate_limited", "every send route is locally rate limited; nothing was sent", undefined, signature);
    throw new RpcPoolError("rate_limited", "every send route refused for rate; nothing was sent", undefined, signature);
  }

  /** Poll `getSignatureStatuses` through the read pool until `commitment` is reached or `timeoutMs` passes. */
  async confirm(signature: string, o: { commitment?: "processed" | "confirmed" | "finalized"; timeoutMs?: number; pollMs?: number } = {}): Promise<{ slot: number; confirmationStatus: string }> {
    const want = o.commitment ?? "confirmed";
    const rank = { processed: 0, confirmed: 1, finalized: 2 } as const;
    const deadline = this.now() + (o.timeoutMs ?? 60_000);
    const pollMs = o.pollMs ?? 500;
    for (;;) {
      const r = await this.read<{ value: Array<{ slot: number; err: unknown; confirmationStatus?: keyof typeof rank } | null> }>("getSignatureStatuses", [[signature], { searchTransactionHistory: false }]);
      const s = r?.value?.[0];
      if (s) {
        if (s.err) throw new RpcPoolError("request", "transaction failed on chain");
        const got = s.confirmationStatus ?? "processed";
        if (rank[got] >= rank[want]) return { slot: s.slot, confirmationStatus: got };
      }
      if (this.now() >= deadline) throw new RpcPoolError("unavailable", "confirmation timed out; the transaction may still land");
      await new Promise<void>((res) => {
        this.timers.setTimeout(res, pollMs);
      });
    }
  }
}
