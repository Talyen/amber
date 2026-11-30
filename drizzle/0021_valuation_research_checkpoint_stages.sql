DO $$
BEGIN
  ALTER TABLE valuation_research_archives ADD COLUMN IF NOT EXISTS parent_checkpoint text;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.valuation_research_archives'::regclass
      AND conname = 'valuation_research_archive_stage'
      AND convalidated
      AND pg_get_constraintdef(oid) LIKE '%checkpoint-%'
      AND pg_get_constraintdef(oid) LIKE '%monitor%'
  ) THEN
    ALTER TABLE valuation_research_archives
      DROP CONSTRAINT IF EXISTS valuation_research_archive_stage,
      ADD CONSTRAINT valuation_research_archive_stage CHECK (
        stage IN ('prepared', 'decision', 'entry', 'review', 'monitor') OR stage ~ '^checkpoint-[1357]-[a-f0-9]{64}$'
      );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.valuation_research_archives'::regclass
      AND conname = 'valuation_research_checkpoint_parent'
  ) THEN
    ALTER TABLE valuation_research_archives
      ADD CONSTRAINT valuation_research_checkpoint_parent CHECK (
        CASE WHEN stage LIKE 'checkpoint-%'
          THEN parent_checkpoint IS NOT NULL
            AND (parent_checkpoint = 'root' OR parent_checkpoint ~ '^[a-f0-9]{64}$')
          ELSE parent_checkpoint IS NULL
        END
      );
  END IF;

  CREATE UNIQUE INDEX IF NOT EXISTS valuation_research_single_checkpoint_successor_idx
    ON valuation_research_archives (cohort_key, split_part(stage, '-', 2), parent_checkpoint)
    WHERE parent_checkpoint IS NOT NULL;
END $$;
