import { after } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/db";
import { apiClientGroup, type ApiOutcome, type ApiSurface } from "@/lib/api-usage-groups";

export { apiClientGroup, apiOutcome, mcpOperation, restOperation, type ApiOutcome, type ApiSurface } from "@/lib/api-usage-groups";

/** Counts requests after the response is sent, so usage tracking never slows or fails a call. */
export function recordApiUsage(request: Request, surface: ApiSurface, operations: { operation: string; outcome: ApiOutcome }[]) {
  const db = getDb();
  if (!db || !operations.length) return;
  const client = apiClientGroup(request.headers.get("user-agent"));
  after(async () => {
    try {
      for (const { operation, outcome } of operations) {
        await db.execute(sql`
          INSERT INTO api_usage_counts (day, surface, operation, client_group, outcome)
          VALUES ((now() at time zone 'UTC')::date, ${surface}, ${operation}, ${client}, ${outcome})
          ON CONFLICT (day, surface, operation, client_group, outcome)
          DO UPDATE SET count = api_usage_counts.count + 1
        `);
      }
    } catch (error) {
      console.error("[amber-api-usage] Counter unavailable:", error);
    }
  });
}
