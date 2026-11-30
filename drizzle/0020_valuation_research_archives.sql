CREATE TABLE IF NOT EXISTS valuation_research_archives (
  cohort_key text NOT NULL,
  stage text NOT NULL,
  payload_sha256 text NOT NULL,
  payload_base64 text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cohort_key, stage),
  CONSTRAINT valuation_research_archive_cohort CHECK (cohort_key ~ '^[0-9]{4}q[1-4]$'),
  CONSTRAINT valuation_research_archive_stage CHECK (stage IN ('prepared', 'decision', 'entry', 'review')),
  CONSTRAINT valuation_research_archive_digest CHECK (payload_sha256 = encode(sha256(decode(payload_base64, 'base64')), 'hex'))
);
