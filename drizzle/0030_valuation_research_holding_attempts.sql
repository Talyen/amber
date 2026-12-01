ALTER TABLE valuation_research_monthly_backups
  ADD COLUMN IF NOT EXISTS holding_attempts jsonb;
