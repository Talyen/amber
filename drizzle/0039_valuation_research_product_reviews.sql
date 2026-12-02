DO $$
BEGIN
CREATE TABLE IF NOT EXISTS valuation_research_product_reviews (
  quarter text NOT NULL,
  payload_sha256 text NOT NULL,
  parent_sha256 text,
  payload bytea NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (quarter, payload_sha256),
  CONSTRAINT valuation_research_product_review_one_successor UNIQUE (quarter, parent_sha256),
  CONSTRAINT valuation_research_product_review_parent FOREIGN KEY (quarter, parent_sha256)
    REFERENCES valuation_research_product_reviews (quarter, payload_sha256),
  CONSTRAINT valuation_research_product_review_quarter CHECK (quarter ~ '^[0-9]{4}q[1-4]$'),
  CONSTRAINT valuation_research_product_review_parent_format CHECK (parent_sha256 IS NULL OR
    (parent_sha256 ~ '^[a-f0-9]{64}$' AND parent_sha256 <> payload_sha256)),
  CONSTRAINT valuation_research_product_review_size CHECK (octet_length(payload) BETWEEN 1 AND 16777216),
  CONSTRAINT valuation_research_product_review_digest CHECK (payload_sha256 = encode(sha256(payload), 'hex'))
);
CREATE UNIQUE INDEX IF NOT EXISTS valuation_research_product_review_one_root_idx
  ON valuation_research_product_reviews (quarter) WHERE parent_sha256 IS NULL;
END $$;
