# Hermes — High-Concurrency Webhook Delivery Engine

Hermes is a headless, durable webhook ingestion and guaranteed-delivery service built in strictly typed TypeScript. It decouples webhook producers from unreliable downstream HTTP receivers—persisting events durably in PostgreSQL, deduplicating retries with atomic idempotency keys, enforcing per-endpoint rate limits in Redis, signing outbound payloads with HMAC-SHA256, and delivering concurrently with lease-based crash recovery, exponential backoff, dead-letter isolation, and manual replay.

---

## Architecture

```text
  Producer Backend
         │
         │  POST /events (with idempotency_key)
         ▼
  ┌──────────────────┐       1. Atomic INSERT ON CONFLICT      ┌────────────────┐
  │  Hermes API      │ ──────────────────────────────────────► │  PostgreSQL 16 │
  │  (Fastify + Zod) │                                         │  - endpoints   │
  └──────────────────┘       2. Post-commit wake-up hint       │  - events      │
         │                   ────────────────────────────────► │  - delivery_logs
         │  202 Accepted                                       └────────────────┘
         │                                                             ▲
  ┌──────────────────┐       4. Atomic Lua Token Bucket                │ 3. FOR UPDATE
  │     Redis 7      │ ◄───────────────────────────────────────► ┌─────┴─────────┐
  │  - Rate Limiter  │                                           │ Hermes Worker │
  │  - Wake-up Queue │                                           │ Pool (N procs)│
  └──────────────────┘                                           └─────┬─────────┘
                                                                       │
                                           5. HMAC-SHA256 + POST (5s)  │
                                                                       ▼
                                                            Downstream Target URL
```

---

## Key Engineering Design Decisions

1. **Atomic Idempotency (`UNIQUE (endpoint_id, idempotency_key)`):**
   Deduplication happens inside PostgreSQL via `INSERT ... ON CONFLICT DO NOTHING`, eliminating check-then-insert race conditions under concurrent retries. Reusing an `idempotency_key` with a mismatched `event_type` or `payload` returns `409 Conflict`.
2. **Two-Phase `FOR UPDATE SKIP LOCKED` + Lease Recovery:**
   Workers claim due events in a short transaction by setting `status = 'processing'` and `locked_until = NOW() + lease`, then immediately release the DB connection before executing outbound `fetch()`. If a worker crashes (`SIGKILL`/OOM) mid-flight, surviving workers reclaim rows whose `locked_until < NOW()`.
3. **Partial Indexes for Hot-Path Queries:**
   `idx_events_claimable` indexes only `WHERE status IN ('pending', 'retrying')`, and `idx_events_stale_locks` indexes only `WHERE status = 'processing'`, keeping worker polling fast regardless of historical `delivered` or `dead_letter` volume.
4. **Atomic Redis Lua Token-Bucket Rate Limiting:**
   `src/redis/rateLimiter.ts` refills and consumes per-endpoint tokens in one atomic `EVAL` step. Locally throttled events are rescheduled without burning retry attempts.
5. **Retry Semantics & Dead-Letter Isolation:**
   `5xx`, `408`, `429` (honoring `Retry-After`), and network/timeout errors retry with exponential backoff + equal jitter. Non-transient `4xx` responses (e.g., `400`, `401`, `404`) immediately transition to `dead_letter` and can be re-queued via `POST /events/:id/replay`.
6. **Security & Resource Safety:**
   - Outbound payloads are signed with `X-Hermes-Signature: t=<unix>,v1=<hmac_sha256>`.
   - SSRF protection (`src/security/ssrf.ts`) blocks loopback/private/link-local targets unless `ALLOW_PRIVATE_NETWORK_TARGETS=true` is explicitly set for local dev/testing.
   - Outbound `fetch()` uses `redirect: 'manual'`, `AbortSignal.timeout`, and caps response snippet reads to 4 KB.

---

## Project Structure

```text
src/
├── api/
│   ├── routes/
│   │   ├── endpoints.ts    # POST /endpoints, GET /endpoints/:id (secret masked)
│   │   └── events.ts       # POST /events, GET /events/:id, POST /events/:id/replay
│   ├── errors.ts           # Typed HTTP error hierarchy
│   ├── schemas.ts          # Zod request validation schemas
│   ├── server.ts           # Fastify v5 server factory + /health probe
│   └── index.ts            # API server entrypoint with graceful shutdown
├── config/
│   └── env.ts              # Zod environment config validation
├── db/
│   ├── migrations/
│   │   └── 001_init.sql    # Core schema (endpoints, events, delivery_logs)
│   ├── migrate.ts          # Idempotent transactional migration runner
│   └── pool.ts             # pg.Pool + withTransaction helper
├── redis/
│   ├── client.ts           # Redis client + bounded wake-up queue
│   └── rateLimiter.ts      # Atomic Lua token-bucket rate limiter
├── security/
│   ├── hmac.ts             # HMAC-SHA256 signing & constant-time verification
│   └── ssrf.ts             # Private/loopback IP & DNS SSRF guard
└── worker/
    ├── backoff.ts          # HTTP classification + exponential backoff with jitter
    ├── claim.ts            # SKIP LOCKED claim, lease reclaim, state transitions
    ├── deliver.ts          # Rate-limited, signed outbound HTTP delivery
    ├── loop.ts             # Bounded-concurrency worker runner + graceful drain
    └── index.ts            # Worker process entrypoint (SIGTERM / SIGINT)
tests/
├── unit.test.ts            # HMAC, backoff, HTTP classification, SSRF unit tests
└── integration.test.ts     # Idempotency, 3-worker processes, chaos & lease recovery
scripts/
└── benchmark.ts            # 1,200-event concurrent load & latency benchmark
```

---

## Quickstart

### Option A: One-Command Full Stack (Docker Compose)
```bash
docker compose up -d --build --wait
```
Open **`http://localhost:3000`** for the built-in **Hermes Webhook Console** (1-click demo endpoint, event burst testing, simulated receiver mode toggles, live delivery logs, and DLQ replay), or hit `/health` directly.

### Option B: Local Development
```bash
# 1. Install dependencies & configure env
npm install
cp .env.example .env

# 2. Start PostgreSQL 16 and Redis 7 only
docker compose up -d --wait postgres redis

# 3. Run database migrations
npm run migrate

# 4. Run API and worker(s) in separate terminals
npm run dev:api
npm run dev:worker
```

---

## API Reference

- `GET /` — Built-in Web Console (live event inspector, burst sender, simulated receiver, and DLQ replay).
- `GET /health` — Verifies PostgreSQL and Redis connectivity.
- `POST /endpoints` — Registers a target URL and returns a one-time `whsec_...` HMAC secret.
- `GET /endpoints` & `GET /endpoints/:id` — Lists/inspects endpoints (HMAC secret omitted).
- `POST /events` — Durably ingests a webhook event (`202` on create, `200` on idempotent replay, `409` on payload mismatch).
- `GET /events` & `GET /events/:id` — Lists events with status counts, or returns an event and ordered `delivery_logs`.
- `POST /events/:id/replay` — Re-queues a `dead_letter` or completed event for immediate redelivery.

---

## Verification & Benchmarks

```bash
npm run typecheck
npm run build
npm test
npm run benchmark
```

### Benchmark Results (Local Docker Postgres 16 + Redis 7, 3 Workers × 20 Concurrency)

Scenario (`scripts/benchmark.ts`): 1,200 concurrent events ingested at 50-way concurrency against a flaky local mock receiver injecting 5% transient HTTP `500` errors and 1–5 ms response jitter.

| Metric | Observed Result |
|---|---|
| Total events ingested & delivered | **1,200 / 1,200** (0 lost) |
| Duplicate `200 OK` deliveries | **0** |
| Total HTTP attempts (incl. 5% `500` retries) | 1,235 |
| Ingestion throughput | **472 events/sec** (2,543 ms total) |
| End-to-end delivery throughput | **356 events/sec** (3,367 ms total) |
| End-to-end latency (`created_at` → `delivered_at`) | p50: **883 ms** · p95: **1,045 ms** · p99: **1,085 ms** |
| Outbound HTTP delivery latency | p50: **15 ms** · p95: **38 ms** · p99: **72 ms** |
