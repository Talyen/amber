DO $$
BEGIN
CREATE TABLE IF NOT EXISTS valuation_research_product_entries (
  quarter text NOT NULL,
  revision_sha256 text NOT NULL,
  parent_sha256 text,
  decision_sha256 text NOT NULL,
  original_entry_sha256 text NOT NULL,
  payload bytea NOT NULL,
  source_sha256s text[] NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (quarter, revision_sha256),
  CONSTRAINT valuation_product_entry_one_successor UNIQUE (quarter, parent_sha256),
  CONSTRAINT valuation_product_entry_parent FOREIGN KEY (quarter, parent_sha256)
    REFERENCES valuation_research_product_entries (quarter, revision_sha256),
  CONSTRAINT valuation_product_entry_scope CHECK (quarter ~ '^[0-9]{4}q[1-4]$' AND
    decision_sha256 ~ '^[a-f0-9]{64}$' AND original_entry_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT valuation_product_entry_parent_format CHECK (parent_sha256 IS NULL OR
    (parent_sha256 ~ '^[a-f0-9]{64}$' AND parent_sha256 <> revision_sha256)),
  CONSTRAINT valuation_product_entry_size CHECK (octet_length(payload) BETWEEN 1 AND 16777216
    AND cardinality(source_sha256s) BETWEEN 4 AND 10000),
  CONSTRAINT valuation_product_entry_digest CHECK (revision_sha256 = encode(sha256(payload), 'hex'))
);
CREATE UNIQUE INDEX IF NOT EXISTS valuation_product_entry_one_root_idx
  ON valuation_research_product_entries (quarter) WHERE parent_sha256 IS NULL;
END $$;
