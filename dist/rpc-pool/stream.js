const defaultTimers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h),
    setInterval: (fn, ms) => {
        const h = setInterval(fn, ms);
        h.unref?.();
        return h;
    },
    clearInterval: (h) => clearInterval(h),
};
export class StreamPool {
    sources;
    opts;
    staleMs;
    retryAfterMs;
    now;
    timers;
    failedAt = new Map();
    lastSlot = new Map();
    active = -1;
    stopActive = null;
    lastMsg = 0;
    watchdog = null;
    running = false;
    switching = false;
    keys = [];
    onUpdate = () => undefined;
    /** Source switches since start (metrics). */
    switches = 0;
    constructor(sources, opts = {}) {
        this.sources = sources;
        this.opts = opts;
        if (sources.length === 0)
            throw new Error("StreamPool needs at least one source");
        this.staleMs = opts.staleMs ?? 5000;
        this.retryAfterMs = opts.retryAfterMs ?? 30_000;
        this.now = opts.now ?? Date.now;
        this.timers = opts.timers ?? defaultTimers;
    }
    activeSource() {
        const s = this.sources[this.active];
        return s ? { id: s.id, kind: s.kind } : null;
    }
    async start(keys, onUpdate) {
        this.keys = keys;
        this.onUpdate = onUpdate;
        this.running = true;
        await this.switchTo(0, false);
        this.watchdog = this.timers.setInterval(() => void this.tick(), Math.max(50, Math.floor(this.staleMs / 2)));
        return async () => {
            this.running = false;
            if (this.watchdog !== null)
                this.timers.clearInterval(this.watchdog);
            await this.stopCurrent();
        };
    }
    deliver(u) {
        const last = this.lastSlot.get(u.pubkey);
        if (last !== undefined && u.slot <= last)
            return; // duplicate or older: drop
        this.lastSlot.set(u.pubkey, u.slot);
        this.lastMsg = this.now();
        this.onUpdate(u);
    }
    async stopCurrent() {
        const s = this.stopActive;
        this.stopActive = null;
        if (s) {
            try {
                await s();
            }
            catch {
                /* already gone */
            }
        }
    }
    /** Start the first source at or after `from` (wrapping once) that is not in its retry cool-off. */
    async switchTo(from, resync) {
        if (this.switching)
            return;
        this.switching = true;
        try {
            await this.stopCurrent();
            const n = this.sources.length;
            for (let k = 0; k < n && this.running; k++) {
                const i = (from + k) % n;
                const src = this.sources[i];
                const failed = this.failedAt.get(src.id);
                if (failed !== undefined && this.now() - failed < this.retryAfterMs && n > 1)
                    continue;
                try {
                    this.stopActive = await src.start(this.keys, (u) => this.deliver({ ...u, source: src.id }), (e) => {
                        this.opts.onSourceError?.(src.id, e?.message ?? "error");
                        void this.onSourceError(i);
                    }, () => {
                        if (this.active === i)
                            this.lastMsg = this.now();
                    });
                    this.active = i;
                    this.lastMsg = this.now();
                    this.failedAt.delete(src.id);
                    if (resync && this.opts.resync) {
                        try {
                            for (const u of await this.opts.resync(this.keys))
                                this.deliver({ ...u, source: u.source || "resync" });
                        }
                        catch {
                            /* resync is best effort; the stream continues */
                        }
                    }
                    return;
                }
                catch (e) {
                    this.opts.onSourceError?.(src.id, `start failed: ${e instanceof Error ? e.message : "error"}`);
                    this.failedAt.set(src.id, this.now());
                }
            }
            this.active = -1; // nothing could start; the watchdog keeps trying
        }
        finally {
            this.switching = false;
        }
    }
    async onSourceError(i) {
        if (!this.running || i !== this.active)
            return;
        this.failedAt.set(this.sources[i].id, this.now());
        this.switches++;
        await this.switchTo(i + 1, true);
    }
    async tick() {
        if (!this.running || this.switching)
            return;
        const now = this.now();
        if (this.active < 0) {
            this.switches++;
            return this.switchTo(0, true);
        }
        if (now - this.lastMsg > this.staleMs) {
            this.opts.onSourceError?.(this.sources[this.active].id, `silent for ${now - this.lastMsg} ms`);
            this.failedAt.set(this.sources[this.active].id, now);
            this.switches++;
            return this.switchTo(this.active + 1, true);
        }
        // On a lower-preference source: go back up as soon as a better one is out of its cool-off.
        for (let i = 0; i < this.active; i++) {
            const failed = this.failedAt.get(this.sources[i].id);
            if (failed === undefined || now - failed >= this.retryAfterMs) {
                this.switches++;
                return this.switchTo(i, true);
            }
        }
    }
}
/** Last-resort source: poll `getMultipleAccounts` through any `read(method, params)` and emit accounts whose data or slot moved. */
export class PollingAccountSource {
    id;
    rpc;
    intervalMs;
    timers;
    kind = "poll";
    constructor(id, rpc, intervalMs = 2000, timers = defaultTimers) {
        this.id = id;
        this.rpc = rpc;
        this.intervalMs = intervalMs;
        this.timers = timers;
    }
    async start(keys, onUpdate) {
        const lastData = new Map();
        const poll = async () => {
            const r = await this.rpc.read("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }], { maxStaleSlots: 0 });
            r.value.forEach((acc, i) => {
                if (!acc)
                    return;
                const data = acc.data[0];
                if (lastData.get(keys[i]) === data)
                    return;
                lastData.set(keys[i], data);
                onUpdate({ pubkey: keys[i], slot: r.context.slot, data, source: this.id });
            });
        };
        void poll().catch(() => undefined);
        const h = this.timers.setInterval(() => void poll().catch(() => undefined), this.intervalMs);
        return () => this.timers.clearInterval(h);
    }
}
