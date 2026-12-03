CREATE TABLE IF NOT EXISTS search_index_snapshots (
  key text PRIMARY KEY,
  exchange_date text NOT NULL,
  entries jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
