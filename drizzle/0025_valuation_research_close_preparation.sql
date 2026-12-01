DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.valuation_research_archives'::regclass
      AND conname = 'valuation_research_archive_stage'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%prepared-close%'
  ) THEN
    ALTER TABLE valuation_research_archives
      DROP CONSTRAINT IF EXISTS valuation_research_archive_stage,
      ADD CONSTRAINT valuation_research_archive_stage CHECK (
        stage IN ('prepared', 'prepared-close', 'decision', 'entry', 'review', 'monitor')
        OR stage ~ '^checkpoint-[1357]-[a-f0-9]{64}$'
      );
  END IF;
END $$;
