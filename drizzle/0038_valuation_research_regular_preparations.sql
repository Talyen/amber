DO $$
BEGIN
CREATE TABLE IF NOT EXISTS valuation_research_regular_preparations (
  quarter text PRIMARY KEY CHECK (quarter ~ '^[0-9]{4}q[1-4]$'),
  payload_sha256 text NOT NULL,
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 67108864),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT valuation_research_regular_preparation_digest CHECK (payload_sha256 = encode(sha256(payload), 'hex'))
);
CREATE TABLE IF NOT EXISTS valuation_research_preparation_selections (
  quarter text PRIMARY KEY CHECK (quarter ~ '^[0-9]{4}q[1-4]$'),
  basis text NOT NULL CHECK (basis IN ('early-backup', 'regular')),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT now()
);
END $$;
