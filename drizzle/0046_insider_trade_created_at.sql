-- When Amber first stored a trade, so a watchlist digest lists each purchase once
-- even when it was filed after the previous digest on the same day.
ALTER TABLE public.insider_trades
  ADD COLUMN IF NOT EXISTS created_at timestamp with time zone DEFAULT now() NOT NULL;
