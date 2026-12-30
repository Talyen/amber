-- Arena keeps the entry price it recorded. These splits restate it on the share
-- basis of the current price, so a split does not look like a gain or loss.
DO $$
BEGIN
  CREATE TABLE IF NOT EXISTS public.stock_splits (
    ticker text NOT NULL REFERENCES public.companies(ticker) ON DELETE CASCADE,
    ex_date date NOT NULL,
    numerator double precision NOT NULL CHECK (numerator > 0),
    denominator double precision NOT NULL CHECK (denominator > 0),
    PRIMARY KEY (ticker, ex_date)
  );

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'arena_positions' AND column_name = 'share_basis_date'
  ) THEN
    ALTER TABLE public.arena_positions
      ADD COLUMN IF NOT EXISTS share_basis_date date DEFAULT ((now() AT TIME ZONE 'America/New_York')::date) NOT NULL;
    -- Earlier entries were priced when they were last written.
    UPDATE public.arena_positions AS position
    SET share_basis_date = (portfolio.last_rebalanced_at AT TIME ZONE 'America/New_York')::date
    FROM public.arena_portfolios AS portfolio
    WHERE portfolio.id = position.portfolio_id;
  END IF;
END $$;
