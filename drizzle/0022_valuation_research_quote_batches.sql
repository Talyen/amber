CREATE TABLE IF NOT EXISTS valuation_research_quote_batches (
  session_date date PRIMARY KEY,
  observed_at timestamptz NOT NULL,
  quotes jsonb NOT NULL,
  CONSTRAINT valuation_research_quote_batch_nonempty CHECK (
    CASE WHEN jsonb_typeof(quotes) = 'array' THEN jsonb_array_length(quotes) > 0 ELSE false END
  )
);
