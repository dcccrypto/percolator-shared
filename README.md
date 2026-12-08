# @percolatorct/shared

Shared utilities for Percolator backend services (API, Indexer, Keeper).

## What's inside

- **Config** — environment loading, validation
- **Database** — Supabase client helpers, query builders
- **Logger** — structured logging with context
- **Monitor** — service health monitoring with alerts
- **Retry** — exponential backoff with jitter
- **Sanitize** — input sanitization
- **Sentry** — error tracking integration
- **Alerts** — alert routing (Discord, etc.)
- **Validation** — Zod schemas for API/config validation
- **Network validation** — RPC endpoint health checks

## Install

```bash
pnpm add @percolatorct/shared
```

## Build

```bash
pnpm build
```

## Test

```bash
pnpm test
```

## License

Apache-2.0

## RPC pool (`src/rpc-pool`, opt-in)

Provider-agnostic multi-RPC layer: scored provider selection, hedged reads with a per-commitment slot watermark (never serves an older slot than already seen), per-provider request-rate and monthly-credit budgets, and separate read / send / stream roles. The send path broadcasts the same signed bytes to several routes (Solana de-dups by signature). Off by default: nothing in this package uses it unless a caller builds a pool, and `poolConfigFromEnv()` returns `null` unless `RPC_POOL_ENABLED=1`.

Config is by env-var NAME (`RPC_PROFILE=free|prod`, `RPC_NETWORK`, `RPC_PROVIDERS` JSON of `{id,urlEnv,roles,tier,...}`), so keys are never in config or logs. Moving from the free dev stack to the paid production stack is a config change only.
