DO $$
BEGIN
CREATE TABLE IF NOT EXISTS valuation_research_public_checkpoints (
  quarter text NOT NULL,
  entry_sha256 text NOT NULL,
  horizon integer NOT NULL,
  evidence_sha256 text NOT NULL,
  parent_sha256 text,
  payload_sha256 text NOT NULL,
  payload bytea NOT NULL,
  source_sha256s text[] NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (quarter, entry_sha256, horizon, evidence_sha256),
  CONSTRAINT valuation_public_checkpoint_successor UNIQUE (quarter, entry_sha256, horizon, parent_sha256),
  CONSTRAINT valuation_public_checkpoint_parent FOREIGN KEY (quarter, entry_sha256, horizon, parent_sha256)
    REFERENCES valuation_research_public_checkpoints (quarter, entry_sha256, horizon, evidence_sha256),
  CONSTRAINT valuation_public_checkpoint_scope CHECK (quarter ~ '^[0-9]{4}q[1-4]$' AND entry_sha256 ~ '^[a-f0-9]{64}$'
    AND horizon IN (1, 3, 5, 7) AND evidence_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT valuation_public_checkpoint_parent_format CHECK (parent_sha256 IS NULL OR
    (parent_sha256 ~ '^[a-f0-9]{64}$' AND parent_sha256 <> evidence_sha256)),
  CONSTRAINT valuation_public_checkpoint_size CHECK (octet_length(payload) BETWEEN 1 AND 16777216),
  CONSTRAINT valuation_public_checkpoint_digest CHECK (payload_sha256 = encode(sha256(payload), 'hex'))
);
CREATE UNIQUE INDEX IF NOT EXISTS valuation_public_checkpoint_one_root_idx
  ON valuation_research_public_checkpoints (quarter, entry_sha256, horizon) WHERE parent_sha256 IS NULL;
END $$;
