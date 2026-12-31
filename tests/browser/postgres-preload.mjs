import { Pool } from "pg";
import { neonConfig } from "@neondatabase/serverless";

const database = new URL(process.env.AMBER_BROWSER_TEST_DATABASE_URL);
if (!["127.0.0.1", "localhost", "[::1]"].includes(database.hostname) ||
    !/^\/amber_browser_[a-f0-9]+$/.test(database.pathname)) {
  throw new Error("The browser fixture requires its own local Postgres database.");
}
// A mixed HTTP/native Postgres fixture uses the real local URL for native
// clients while still routing the Neon HTTP adapter through this preload.
if (process.env.DATABASE_URL === database.href) {
  neonConfig.fetchEndpoint = () => "https://api.amber-test.invalid/sql";
}

// Share connections across requests, never transactions. Short-lived CLI
// fixtures can exit as soon as the last request completes.
const pool = new Pool({ connectionString: database.href, allowExitOnIdle: true, idleTimeoutMillis: 300 });
const originalFetch = globalThis.fetch;
const rawText = { getTypeParser: () => (value) => value };
async function query(client, { query: statement, params }) {
  const { fields, rows, rowCount, command } = await client.query({
    text: statement, values: params, queryMode: "extended", rowMode: "array", types: rawText,
  });
  return { fields, rows, rowCount, command };
}

// Exercise Drizzle and the normal HTTP route handlers against local Postgres.
globalThis.fetch = async (input, options) => {
  // Fix the benchmark window for the February 2022 archived portfolio.
  const target = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (target.hostname === "query1.finance.yahoo.com" && target.pathname.endsWith("/chart/SPY") &&
      Number(target.searchParams.get("period2")) === Date.UTC(2023, 0, 1) / 1000) {
    const timestamp = ["2022-01-31", "2022-02-28"].map(day => Date.parse(day) / 1000);
    const indicators = { quote: [{ close: [100, 105] }], adjclose: [{ adjclose: [100, 105] }] };
    return Response.json({ chart: { result: [{ timestamp, indicators }] } });
  }
  if (String(input) === "https://api.resend.com/emails") {
    const headers = new Headers(options?.headers);
    const message = JSON.parse(options.body);
    if (headers.get("authorization") !== "Bearer amber-fixture-resend" ||
        message.to.length !== 1 ||
        !message.to.every((email) => email.endsWith("@example.test") || email === "delivered@resend.dev")) {
      throw new Error("The browser fixture only sends to test addresses.");
    }
    const result = await pool.query(`
      INSERT INTO fixture_resend_messages (idempotency_key, message) VALUES ($1, $2)
      ON CONFLICT (idempotency_key) DO UPDATE SET attempts = fixture_resend_messages.attempts + 1
      WHERE fixture_resend_messages.message = excluded.message
      RETURNING idempotency_key
    `, [headers.get("idempotency-key"), message]);
    return result.rowCount ? Response.json({ id: "fixture-resend-id" })
      : Response.json({ name: "invalid_idempotent_request" }, { status: 409 });
  }
  if (String(input) !== "https://api.amber-test.invalid/sql") return originalFetch(input, options);
  const body = JSON.parse(options.body);
  const client = await pool.connect();
  let failed = false;
  try {
    if (!body.queries) return Response.json(await query(client, body));

    await client.query("BEGIN");
    const results = [];
    for (const statement of body.queries) results.push(await query(client, statement));
    await client.query("COMMIT");
    return Response.json({ results });
  } catch (error) {
    // Discard the connection on failure so an aborted transaction cannot leak.
    failed = true;
    return Response.json({ message: error.message, code: error.code, constraint: error.constraint }, { status: 400 });
  } finally {
    client.release(failed);
  }
};
