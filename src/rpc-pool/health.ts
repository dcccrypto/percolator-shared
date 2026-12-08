import { CreditCounter, TokenBucket, DEMOTE_AT } from "./budget.js";
import type { ProviderSnapshot, ProviderSpec } from "./types.js";

const RING = 64;
const EWMA_ALPHA = 0.2;
/** Latency assumed for a provider with no samples yet (so it is tried, but a measured fast one beats it). */
const PRIOR_MS = 300;

export interface CooldownPolicy {
  baseMs: number;
  maxMs: number;
  /** Two ambiguous failures inside this window cool the provider (one does not). */
  strikeWindowMs: number;
}

/** Mutable per-provider state: latency, error rate, cooldown, rate bucket and credit counter. */
export class ProviderState {
  readonly id: string;
  readonly spec: ProviderSpec;
  private samples: number[] = [];
  private ewmaMs: number | null = null;
  private errEwma = 0;
  private strikes: number[] = [];
  private consecutiveCools = 0;
  cooldownUntil = 0;
  /** Cluster/genesis mismatch: never used for the life of the process. */
  refused = false;
  requests = 0;
  errors = 0;
  rateLimited = 0;
  hedgeWins = 0;
  readonly bucket: TokenBucket | null;
  readonly credits: CreditCounter | null;

  constructor(spec: ProviderSpec, now: number) {
    this.id = spec.id;
    this.spec = spec;
    this.bucket = spec.rps && spec.rps > 0 ? new TokenBucket(spec.rps, spec.burst ?? Math.max(1, spec.rps), now) : null;
    this.credits = spec.credits ? new CreditCounter(spec.credits) : null;
  }

  hasRole(r: "read" | "send" | "stream"): boolean {
    return this.spec.roles.includes(r);
  }

  isCooling(now: number): boolean {
    return now < this.cooldownUntil;
  }
  budgetFraction(now: number): number {
    return this.credits ? this.credits.fraction(now) : 0;
  }
  exhausted(now: number): boolean {
    return this.credits !== null && this.budgetFraction(now) >= 1;
  }
  demoted(now: number): boolean {
    return this.credits !== null && this.budgetFraction(now) >= DEMOTE_AT;
  }

  recordSuccess(ms: number): void {
    this.requests++;
    this.samples.push(ms);
    if (this.samples.length > RING) this.samples.shift();
    this.ewmaMs = this.ewmaMs === null ? ms : this.ewmaMs * (1 - EWMA_ALPHA) + ms * EWMA_ALPHA;
    this.errEwma *= 1 - EWMA_ALPHA;
    this.consecutiveCools = 0;
    this.cooldownUntil = 0;
    this.strikes = [];
  }

  /** `definite`: refused (429/401/403/quota/non-JSON) cools at once; ambiguous (timeout/5xx/network) on the second strike. */
  recordFailure(now: number, kind: { definite: boolean; rateLimited?: boolean; retryAfterMs?: number }, policy: CooldownPolicy): void {
    this.requests++;
    this.errors++;
    if (kind.rateLimited) this.rateLimited++;
    this.errEwma = this.errEwma * (1 - EWMA_ALPHA) + EWMA_ALPHA;
    let cool = kind.definite;
    if (!cool) {
      this.strikes = this.strikes.filter((t) => now - t < policy.strikeWindowMs);
      this.strikes.push(now);
      cool = this.strikes.length >= 2;
    }
    if (cool) {
      const exp = Math.min(policy.maxMs, policy.baseMs * 2 ** this.consecutiveCools);
      this.consecutiveCools++;
      this.cooldownUntil = now + Math.min(policy.maxMs, Math.max(exp, kind.retryAfterMs ?? 0));
      this.strikes = [];
    }
  }

  p50(): number | null {
    return this.pct(0.5);
  }
  p95(): number | null {
    return this.pct(0.95);
  }
  private pct(q: number): number | null {
    if (this.samples.length === 0) return null;
    const s = [...this.samples].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  }

  /** Higher is better: (1 - error rate) / latency, times the configured weight. */
  score(): number {
    return (((1 - Math.min(0.99, this.errEwma)) / Math.max(1, this.ewmaMs ?? PRIOR_MS)) * (this.spec.weight ?? 1)) * 1000;
  }

  snapshot(now: number): ProviderSnapshot {
    const state = this.refused ? "refused" : this.exhausted(now) ? "exhausted" : this.isCooling(now) ? "cooling" : this.demoted(now) ? "demoted" : "ok";
    return {
      id: this.id,
      tier: this.spec.tier ?? "unknown",
      roles: this.spec.roles,
      state,
      score: Math.round(this.score() * 1000) / 1000,
      latencyMsP50: this.p50(),
      latencyMsP95: this.p95(),
      requests: this.requests,
      errors: this.errors,
      rateLimited: this.rateLimited,
      hedgeWins: this.hedgeWins,
      creditsUsed: this.credits ? Math.round(this.budgetFraction(now) * 10000) / 10000 : null,
      cooldownMsLeft: Math.max(0, this.cooldownUntil - now),
    };
  }
}
