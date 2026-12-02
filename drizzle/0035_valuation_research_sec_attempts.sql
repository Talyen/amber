DO $$
BEGIN
CREATE TABLE IF NOT EXISTS valuation_research_sec_attempts (
  attempt_id uuid NOT NULL,
  phase text NOT NULL,
  parent_phase text,
  series text NOT NULL,
  quarter text NOT NULL,
  entry_sha256 text NOT NULL,
  horizon integer NOT NULL,
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  status text NOT NULL,
  payload_sha256 text NOT NULL,
  payload bytea NOT NULL,
  source_sha256s text[] NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (attempt_id, phase),
  CONSTRAINT valuation_sec_attempt_start FOREIGN KEY (attempt_id, parent_phase)
    REFERENCES valuation_research_sec_attempts (attempt_id, phase),
  CONSTRAINT valuation_sec_attempt_scope CHECK (series IN ('product','public') AND quarter ~ '^[0-9]{4}q[1-4]$'
    AND entry_sha256 ~ '^[a-f0-9]{64}$' AND horizon IN (1,3,5)),
  CONSTRAINT valuation_sec_attempt_phase CHECK ((phase = 'started' AND parent_phase IS NULL AND completed_at IS NULL AND status = 'started') OR
    (phase = 'finished' AND parent_phase IS NOT NULL AND parent_phase = 'started' AND completed_at IS NOT NULL AND completed_at >= started_at AND
     status IN ('checkpoint-appended','partial','no-new-comparable-public-filings','source-unavailable','failed','no-remaining-public-filing-targets'))),
  CONSTRAINT valuation_sec_attempt_size CHECK (octet_length(payload) BETWEEN 1 AND 65536 AND cardinality(source_sha256s) <= 10000),
  CONSTRAINT valuation_sec_attempt_digest CHECK (payload_sha256 = encode(sha256(payload), 'hex'))
);
CREATE INDEX IF NOT EXISTS valuation_sec_attempt_history_idx
  ON valuation_research_sec_attempts (series, quarter, entry_sha256, horizon, started_at) WHERE phase = 'started';
END $$;
