import { metric } from "@vercel/functions";
import { apiClientGroup, type ApiOutcome, type ApiSurface } from "./api-usage-groups.ts";

export { apiClientGroup, apiOutcome, mcpOperation, restOperation, type ApiOutcome, type ApiSurface } from "./api-usage-groups.ts";

/**
 * Counts requests as Vercel custom metrics. A Postgres counter would wake Neon and keep it
 * running for five minutes after every isolated API call.
 */
export function recordApiUsage(request: Request, surface: ApiSurface, operations: { operation: string; outcome: ApiOutcome }[]) {
  const client = apiClientGroup(request.headers.get("user-agent"));
  try {
    for (const { operation, outcome } of operations) {
      metric("api.requests", 1, { surface, operation, client, outcome });
    }
  } catch (error) {
    console.error("[amber-api-usage] Metric unavailable:", error);
  }
}
