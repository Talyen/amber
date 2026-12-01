DO $$
BEGIN
  CREATE TABLE IF NOT EXISTS valuation_research_split_snapshots (
    revision text PRIMARY KEY,
    csv_sha256 text NOT NULL REFERENCES valuation_research_source_objects (source_sha256),
    observed_at timestamptz NOT NULL,
    receipt bytea NOT NULL,
    receipt_sha256 text NOT NULL,
    CONSTRAINT valuation_research_split_revision CHECK (revision ~ '^[0-9a-v]{32}$'),
    CONSTRAINT valuation_research_split_receipt CHECK (octet_length(receipt) <= 16384 AND receipt_sha256 = encode(sha256(receipt), 'hex'))
  );
  CREATE INDEX IF NOT EXISTS valuation_research_split_observed_idx ON valuation_research_split_snapshots (observed_at DESC, revision);
END
$$;
