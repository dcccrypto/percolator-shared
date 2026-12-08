/** Token bucket: `rps` tokens per second, capacity `burst`. Time is injected so tests need no real clock. */
export class TokenBucket {
    rps;
    burst;
    tokens;
    last;
    constructor(rps, burst, now) {
        this.rps = rps;
        this.burst = burst;
        this.tokens = burst;
        this.last = now;
    }
    tryTake(now) {
        const dt = Math.max(0, now - this.last) / 1000;
        this.last = now;
        this.tokens = Math.min(this.burst, this.tokens + dt * this.rps);
        if (this.tokens >= 1) {
            this.tokens -= 1;
            return true;
        }
        return false;
    }
}
function windowKey(period, now) {
    const d = new Date(now);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    return period === "month" ? `m:${y}-${m}` : `d:${y}-${m}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
/** Credits spent in the current UTC window; resets when the window rolls over. */
export class CreditCounter {
    spec;
    key = "";
    used = 0;
    constructor(spec) {
        this.spec = spec;
    }
    cost(method) {
        return this.spec.costs?.[method] ?? this.spec.defaultCost ?? 1;
    }
    roll(now) {
        const k = windowKey(this.spec.period, now);
        if (k !== this.key) {
            this.key = k;
            this.used = 0;
        }
    }
    add(method, now) {
        this.roll(now);
        this.used += this.cost(method);
    }
    /** Used / limit in the current window. */
    fraction(now) {
        this.roll(now);
        return this.spec.limit > 0 ? this.used / this.spec.limit : 0;
    }
}
/** Above this share of its budget a provider is demoted to hedge-only (tried after the others). */
export const DEMOTE_AT = 0.8;
