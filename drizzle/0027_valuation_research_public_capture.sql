DO $$
BEGIN
CREATE TABLE IF NOT EXISTS valuation_research_public_capture (
  quarter text NOT NULL,
  sequence integer NOT NULL,
  kind text NOT NULL,
  parent_sha256 text,
  baseline_sha256 text NOT NULL,
  manifest_sha256 text NOT NULL,
  payload_sha256 text NOT NULL,
  payload bytea NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT valuation_research_public_capture_pkey PRIMARY KEY (quarter, sequence),
  CONSTRAINT valuation_research_public_capture_digest_unique UNIQUE (quarter, payload_sha256),
  CONSTRAINT valuation_research_public_capture_parent_unique UNIQUE (quarter, parent_sha256),
  CONSTRAINT valuation_research_public_capture_parent FOREIGN KEY (quarter, parent_sha256)
    REFERENCES valuation_research_public_capture (quarter, payload_sha256),
  CONSTRAINT valuation_research_public_capture_quarter CHECK (quarter ~ '^[0-9]{4}q[1-4]$'),
  CONSTRAINT valuation_research_public_capture_stage CHECK (
    (sequence = 0 AND parent_sha256 IS NULL AND kind IN ('decision-attempt', 'decision'))
    OR (sequence > 0 AND parent_sha256 IS NOT NULL AND kind IN ('decision-attempt', 'decision', 'entry'))
  ),
  CONSTRAINT valuation_research_public_capture_parent_format CHECK (
    baseline_sha256 ~ '^[a-f0-9]{64}$' AND manifest_sha256 ~ '^[a-f0-9]{64}$'
    AND (parent_sha256 IS NULL OR (parent_sha256 ~ '^[a-f0-9]{64}$' AND parent_sha256 <> payload_sha256))
  ),
  CONSTRAINT valuation_research_public_capture_size CHECK (octet_length(payload) BETWEEN 1 AND 134217728),
  CONSTRAINT valuation_research_public_capture_digest CHECK (payload_sha256 = encode(sha256(payload), 'hex'))
);

CREATE UNIQUE INDEX IF NOT EXISTS valuation_research_public_capture_one_decision_idx
  ON valuation_research_public_capture (quarter)
  WHERE kind = 'decision';
END $$;
