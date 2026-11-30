CREATE TABLE IF NOT EXISTS valuation_research_source_objects (
  source_sha256 text PRIMARY KEY,
  gzip_sha256 text NOT NULL,
  gzip_base64 text NOT NULL,
  CONSTRAINT valuation_research_source_digest
    CHECK (source_sha256 ~ '^[a-f0-9]{64}$'
      AND gzip_sha256 = encode(sha256(decode(gzip_base64, 'base64')), 'hex'))
);
