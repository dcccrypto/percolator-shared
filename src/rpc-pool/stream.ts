import type { PoolTimers } from "./types.js";

/**
 * Stream pool: one interface for account updates whether they come from Yellowstone gRPC (paid, mainnet), a WebSocket
 * `accountSubscribe` (free) or polling (last resort). The pool keeps ONE source active, de-duplicates by (account, slot),
 * watches for silence, fails over down the preference list and then calls `resync` so no update is missed in the gap.
 */
export interface AccountUpdate {
  pubkey: string;
  slot: number;
  /** base64 account data. */
  data: string;
  source: string;
}

export type StopFn = () => void | Promise<void>;

export interface StreamSource {
  id: string;
  kind: "grpc" | "ws" | "poll";
  /** `onAlive` (optional) lets a source prove liveness without an account update (e.g. a slot heartbeat on a quiet market). */
  start(keys: readonly string[], onUpdate: (u: AccountUpdate) => void, onError: (e: Error) => void, onAlive?: () => void): Promise<StopFn>;
}

export interface StreamPoolOptions {
  /** No message from the active source for this long = failover (default 5 s). */
  staleMs?: number;
  /** A failed source is not retried for this long (default 30 s). */
  retryAfterMs?: number;
  /** Called after every switch with the account keys; returns the current values so the gap is closed. */
  resync?: (keys: readonly string[]) => Promise<AccountUpdate[]>;
  now?: () => number;
  /** Called when a source fails to start or reports an error (id plus a short reason, never a URL). */
  onSourceError?: (id: string, reason: string) => void;
  timers?: PoolTimers & { setInterval(fn: () => void, ms: number): unknown; clearInterval(h: unknown): void };
}

const defaultTimers = {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn: () => void, ms: number) => {
    const h = setInterval(fn, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearInterval: (h: unknown) => clearInterval(h as ReturnType<typeof setInterval>),
};

export class StreamPool {
  private readonly staleMs: number;
  private readonly retryAfterMs: number;
  private readonly now: () => number;
  private readonly timers: NonNullable<StreamPoolOptions["timers"]>;
  private readonly failedAt = new Map<string, number>();
  private readonly lastSlot = new Map<string, number>();
  private active = -1;
  private stopActive: StopFn | null = null;
  private lastMsg = 0;
  private watchdog: unknown = null;
  private running = false;
  private switching = false;
  private keys: readonly string[] = [];
  /** A source reported an error while a switch was in flight; handled once the switch ends. */
  private pendingFail: number | null = null;
  /** The source whose start() is in flight inside switchTo (-1 when none). */
  private starting = -1;
  private onUpdate: (u: AccountUpdate) => void = () => undefined;
  /** Source switches since start (metrics). */
  switches = 0;

  constructor(
    private readonly sources: readonly StreamSource[],
    private readonly opts: StreamPoolOptions = {},
  ) {
    if (sources.length === 0) throw new Error("StreamPool needs at least one source");
    this.staleMs = opts.staleMs ?? 5000;
    this.retryAfterMs = opts.retryAfterMs ?? 30_000;
    this.now = opts.now ?? Date.now;
    this.timers = opts.timers ?? defaultTimers;
  }

  activeSource(): { id: string; kind: StreamSource["kind"] } | null {
    const s = this.sources[this.active];
    return s ? { id: s.id, kind: s.kind } : null;
  }

  async start(keys: readonly string[], onUpdate: (u: AccountUpdate) => void): Promise<StopFn> {
    this.keys = keys;
    this.onUpdate = onUpdate;
    this.running = true;
    await this.switchTo(0, false);
    this.watchdog = this.timers.setInterval(() => void this.tick(), Math.max(50, Math.floor(this.staleMs / 2)));
    let stopP: Promise<void> | null = null; // per start: a restarted pool gets a fresh stop
    return () => (stopP ??= this.stopAll());
  }

  private deliver(u: AccountUpdate): void {
    if (!this.running) return;
    const last = this.lastSlot.get(u.pubkey);
    if (last !== undefined && u.slot <= last) return; // duplicate or older: drop
    this.lastSlot.set(u.pubkey, u.slot);
    this.lastMsg = this.now();
    this.onUpdate(u);
  }

  private async stopAll(): Promise<void> {
    this.running = false;
    if (this.watchdog !== null) this.timers.clearInterval(this.watchdog);
    await this.stopCurrent();
    this.active = -1;
    // Wait for an in-flight start so its source is torn down before the caller's await stop() resolves (R2).
    if (this.switchP) await this.switchP.catch(() => undefined);
    await this.stopCurrent();
  }

  /** Call the observability hook without letting a throwing hook break failover. Reasons are redacted of URLs. */
  private report(id: string, reason: string): void {
    try {
      this.opts.onSourceError?.(id, redactUrls(reason));
    } catch {
      /* observability only */
    }
  }

  private async stopCurrent(): Promise<void> {
    const s = this.stopActive;
    this.stopActive = null;
    if (s) {
      try {
        await s();
      } catch {
        /* already gone */
      }
    }
  }

  /** Start the first source at or after `from` (wrapping once) that is not in its retry cool-off. */
  private switchP: Promise<void> | null = null;

  private switchTo(from: number, resync: boolean): Promise<void> {
    const p = this.doSwitchTo(from, resync);
    this.switchP = p;
    return p;
  }

  private async doSwitchTo(from: number, resync: boolean): Promise<void> {
    if (this.switching) return;
    this.switching = true;
    try {
      await this.stopCurrent();
      const n = this.sources.length;
      for (let k = 0; k < n && this.running; k++) {
        const i = (from + k) % n;
        const src = this.sources[i]!;
        const failed = this.failedAt.get(src.id);
        if (failed !== undefined && this.now() - failed < this.retryAfterMs && n > 1) continue;
        try {
          this.starting = i;
          const stop = await src.start(
            this.keys,
            (u) => this.deliver({ ...u, source: src.id }),
            (e) => {
              this.report(src.id, e?.message ?? "error");
              void this.onSourceError(i);
            },
            () => {
              if (this.active === i) this.lastMsg = this.now();
            },
          );
          this.starting = -1;
          if (!this.running) {
            // stop() landed while this start was in flight: don't leak the started source.
            try {
              await stop();
            } catch {
              /* already gone */
            }
            return;
          }
          this.stopActive = stop;
          this.active = i;
          this.lastMsg = this.now();
          if (this.pendingFail !== i) this.failedAt.delete(src.id);
          if (resync && this.opts.resync) {
            try {
              for (const u of await this.opts.resync(this.keys)) this.deliver({ ...u, source: u.source || "resync" });
            } catch {
              /* resync is best effort; the stream continues */
            }
          }
          return;
        } catch (e) {
          this.starting = -1;
          this.report(src.id, `start failed: ${e instanceof Error ? e.message : "error"}`);
          this.failedAt.set(src.id, this.now());
        }
      }
      this.active = -1; // nothing could start; the watchdog keeps trying
    } finally {
      this.switching = false;
      // Inside finally: the success path leaves with `return`, which still runs finally but skips anything after it.
      const pf = this.pendingFail;
      this.pendingFail = null;
      if (pf !== null && this.running) void this.onSourceError(pf);
    }
  }

  private async onSourceError(i: number): Promise<void> {
    if (!this.running) return;
    if (this.switching) {
      if (this.active === i || this.starting === i || this.active < 0) this.pendingFail = i;
      return;
    }
    if (i !== this.active) return;
    this.failedAt.set(this.sources[i]!.id, this.now());
    this.switches++;
    await this.switchTo(i + 1, true);
  }

  private async tick(): Promise<void> {
    if (!this.running || this.switching) return;
    const now = this.now();
    if (this.active < 0) {
      this.switches++;
      return this.switchTo(0, true);
    }
    if (now - this.lastMsg > this.staleMs) {
      this.report(this.sources[this.active]!.id, `silent for ${now - this.lastMsg} ms`);
      this.failedAt.set(this.sources[this.active]!.id, now);
      this.switches++;
      return this.switchTo(this.active + 1, true);
    }
    // On a lower-preference source: go back up as soon as a better one is out of its cool-off.
    for (let i = 0; i < this.active; i++) {
      const failed = this.failedAt.get(this.sources[i]!.id);
      if (failed === undefined || now - failed >= this.retryAfterMs) {
        this.switches++;
        return this.switchTo(i, true);
      }
    }
  }
}

/** Last-resort source: poll `getMultipleAccounts` through any `read(method, params)` and emit accounts whose data or slot moved. */
export class PollingAccountSource implements StreamSource {
  readonly kind = "poll" as const;
  constructor(
    readonly id: string,
    private readonly rpc: { read<T>(method: string, params: unknown[], o?: { maxStaleSlots?: number }): Promise<T> },
    private readonly intervalMs = 2000,
    private readonly timers: Pick<NonNullable<StreamPoolOptions["timers"]>, "setInterval" | "clearInterval"> = defaultTimers,
  ) {}

  async start(
    keys: readonly string[],
    onUpdate: (u: AccountUpdate) => void,
    _onError?: (e: Error) => void,
    onAlive?: () => void,
  ): Promise<StopFn> {
    const lastData = new Map<string, string>();
    const poll = async () => {
      const r = await this.rpc.read<{ context: { slot: number }; value: Array<{ data: [string, string] } | null> }>(
        "getMultipleAccounts",
        [keys, { encoding: "base64", commitment: "confirmed" }],
        { maxStaleSlots: 0 },
      );
      r.value.forEach((acc, i) => {
        if (!acc) return;
        const data = acc.data[0];
        if (lastData.get(keys[i]!) === data) return;
        lastData.set(keys[i]!, data);
        onUpdate({ pubkey: keys[i]!, slot: r.context.slot, data, source: this.id });
      });
      // A successful poll proves this source is alive even when nothing changed (quiet market): without this
      // the watchdog dropped the last-resort poll after staleMs and the pool sat with no source.
      onAlive?.();
    };
    void poll().catch(() => undefined);
    const h = this.timers.setInterval(() => void poll().catch(() => undefined), this.intervalMs);
    return () => this.timers.clearInterval(h);
  }
}

/** Replace anything that looks like a URL (may carry an API key) before it reaches a log or hook. */
export function redactUrls(s: string): string {
  return s.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>");
}
