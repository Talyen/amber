CREATE INDEX IF NOT EXISTS user_valuation_presets_public_updated_idx
  ON user_valuation_presets (updated_at DESC)
  WHERE is_public = true;

CREATE INDEX IF NOT EXISTS user_valuation_presets_public_ticker_updated_idx
  ON user_valuation_presets (ticker, updated_at DESC)
  WHERE is_public = true;

CREATE INDEX IF NOT EXISTS diffs_date_idx
  ON filing_diffs (filing_date DESC);

CREATE INDEX IF NOT EXISTS diffs_type_date_idx
  ON filing_diffs (filing_type, filing_date DESC);
