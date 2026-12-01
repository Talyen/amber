CREATE TABLE IF NOT EXISTS valuation_research_monthly_backups (
  kind text NOT NULL,
  month text NOT NULL,
  selection_sha256 text NOT NULL,
  payload_sha256 text NOT NULL,
  payload bytea NOT NULL,
  benchmark boolean NOT NULL,
  holding_receipts integer NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, month, selection_sha256),
  CONSTRAINT valuation_research_monthly_kind CHECK (kind IN ('registered', 'rehearsal')),
  CONSTRAINT valuation_research_monthly_month CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  CONSTRAINT valuation_research_monthly_selection CHECK (selection_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT valuation_research_monthly_holding_count CHECK (holding_receipts BETWEEN 0 AND 10000),
  CONSTRAINT valuation_research_monthly_size CHECK (octet_length(payload) BETWEEN 1 AND 16777216),
  CONSTRAINT valuation_research_monthly_digest CHECK (payload_sha256 = encode(sha256(payload), 'hex'))
);
