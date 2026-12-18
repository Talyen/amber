-- Daily request counts for the public REST API and MCP server, grouped by
-- operation, client family and outcome. No addresses, keys or user agents are stored.
CREATE TABLE IF NOT EXISTS public.api_usage_counts (
  day date NOT NULL,
  surface text NOT NULL,
  operation text NOT NULL,
  client_group text NOT NULL,
  outcome text NOT NULL,
  count integer NOT NULL DEFAULT 1,
  PRIMARY KEY (day, surface, operation, client_group, outcome)
);
