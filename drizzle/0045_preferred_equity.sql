-- Preferred stock and its dividends, so book value and returns for banks and insurers
-- describe common shareholders. Null means the filings do not establish the amount.
ALTER TABLE public.annual_financials
  ADD COLUMN IF NOT EXISTS preferred_equity double precision,
  ADD COLUMN IF NOT EXISTS preferred_dividends double precision;
