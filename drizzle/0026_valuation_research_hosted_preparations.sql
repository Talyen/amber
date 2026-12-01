CREATE TABLE IF NOT EXISTS valuation_research_hosted_preparations (
  quarter text PRIMARY KEY,
  payload_sha256 text NOT NULL,
  payload bytea NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT valuation_research_hosted_preparation_quarter
    CHECK (quarter ~ '^[0-9]{4}q[1-4]$'),
  CONSTRAINT valuation_research_hosted_preparation_size
    CHECK (octet_length(payload) BETWEEN 1 AND 67108864),
  CONSTRAINT valuation_research_hosted_preparation_digest
    CHECK (payload_sha256 = encode(sha256(payload), 'hex'))
);
