CREATE TABLE IF NOT EXISTS valuation_research_partial_quotes (
  session_date date NOT NULL,
  roster_sha256 text NOT NULL,
  payload_sha256 text NOT NULL,
  observed_at timestamptz NOT NULL,
  payload bytea NOT NULL,
  PRIMARY KEY (session_date, roster_sha256, payload_sha256),
  CONSTRAINT valuation_partial_quote_roster CHECK (roster_sha256 ~ '^[a-f0-9]{64}$'),
  CONSTRAINT valuation_partial_quote_payload CHECK (
    octet_length(payload) BETWEEN 1 AND 1048576
    AND payload_sha256 = encode(sha256(payload), 'hex')
  )
);
