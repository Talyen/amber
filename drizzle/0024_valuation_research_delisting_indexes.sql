CREATE TABLE IF NOT EXISTS valuation_research_delisting_indexes (
  index_date date NOT NULL,
  source_sha256 text NOT NULL,
  notices jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (index_date, source_sha256),
  CONSTRAINT valuation_research_delisting_index_evidence CHECK (
    source_sha256 ~ '^[a-f0-9]{64}$' AND jsonb_typeof(notices) = 'array'
  )
);
