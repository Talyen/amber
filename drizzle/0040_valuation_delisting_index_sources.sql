CREATE TABLE IF NOT EXISTS valuation_research_delisting_index_sources (
  index_date date NOT NULL,
  source_sha256 text NOT NULL,
  notices_sha256 text NOT NULL CHECK (notices_sha256 ~ '^[a-f0-9]{64}$'),
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (index_date, source_sha256),
  CONSTRAINT valuation_delisting_source_object_fk FOREIGN KEY (source_sha256)
    REFERENCES valuation_research_source_objects(source_sha256),
  CONSTRAINT valuation_delisting_index_fk FOREIGN KEY (index_date, source_sha256)
    REFERENCES valuation_research_delisting_indexes(index_date, source_sha256)
);
