-- Hermes 001_init.sql
-- Core schema for durable webhook endpoints, events, and delivery attempt logs.

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE endpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  rate_limit_per_sec INTEGER NOT NULL DEFAULT 10 CHECK (rate_limit_per_sec > 0),
  rate_limit_burst INTEGER NOT NULL DEFAULT 20 CHECK (rate_limit_burst > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_endpoints_updated_at
  BEFORE UPDATE ON endpoints
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TABLE events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint_id UUID NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'retrying', 'delivered', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_events_endpoint_idempotency UNIQUE (endpoint_id, idempotency_key)
);

CREATE TRIGGER trg_events_updated_at
  BEFORE UPDATE ON events
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

-- Hot path: worker polls claimable events ordered by due time.
CREATE INDEX idx_events_claimable
  ON events (next_attempt_at)
  WHERE status IN ('pending', 'retrying');

-- Crash recovery path: reclaim events whose worker lease expired.
CREATE INDEX idx_events_stale_locks
  ON events (locked_until)
  WHERE status = 'processing';

CREATE INDEX idx_events_endpoint_created
  ON events (endpoint_id, created_at DESC);

CREATE TABLE delivery_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  endpoint_id UUID NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  http_status INTEGER,
  response_snippet TEXT,
  error_message TEXT,
  latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
  succeeded BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_delivery_logs_event_id
  ON delivery_logs (event_id, attempt_number ASC);
