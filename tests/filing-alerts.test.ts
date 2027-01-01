import assert from "node:assert/strict";
import { test } from "node:test";
import { neonConfig } from "@neondatabase/serverless";
import { dispatchFilingAlerts } from "../scripts/send-filing-alerts.ts";
import { loadAppSource } from "./helpers/app-source.ts";
import { canRetryAlertDelivery, filingAlertEmailIsVerified, EmailRejectedError, renderFilingAlertHtml, sendAlertEmail } from "../src/lib/alert-email.ts";

test("filing alert HTML includes an escaped saved thesis check when drift is provided", () => {
  const base = {
    companyName: "Example Corp",
    ticker: "ABC",
    filingType: "10-Q",
    filingDate: "2026-12-19",
    accession: "0000000001-26-000001",
    companyUrl: "https://amberstocks.com/t/ABC",
    unsubscribeUrl: "https://amberstocks.com/api/alerts/manage?action=unsubscribe&token=abc",
  };
  assert.doesNotMatch(renderFilingAlertHtml(base), /SAVED THESIS CHECK/);
  const html = renderFilingAlertHtml({
    ...base,
    thesisDrift: {
      status: "trailing",
      lens: "fcf",
      summary: "8.0% rev CAGR trails 15.0% thesis (-7.0 pts) <check>",
    },
  });
  assert.match(html, /SAVED THESIS CHECK \(FCF\)/);
  assert.match(html, /Trailing/);
  assert.match(html, /&lt;check&gt;/);
});

test("only the signed-in account's verified email can skip filing alert confirmation", () => {
  const email = "reader@example.test";
  assert.equal(filingAlertEmailIsVerified(email), false);
  assert.equal(filingAlertEmailIsVerified(email, { email, emailVerified: false }), false);
  assert.equal(filingAlertEmailIsVerified(email, { email: "other@example.test", emailVerified: true }), false);
  assert.equal(filingAlertEmailIsVerified(email, { email: "Reader@example.test", emailVerified: true }), true);
});

test("unresolved alert deliveries stop before the provider's idempotency key expires", () => {
  const startedAt = new Date("2026-11-01T00:00:00Z");
  assert.equal(canRetryAlertDelivery(startedAt, Date.parse("2026-11-01T22:59:00Z")), true);
  assert.equal(canRetryAlertDelivery(startedAt, Date.parse("2026-11-01T23:00:00Z")), false);
});

test("email delivery retries an in-progress idempotent request and stops on a conflicting payload", async (t) => {
  let requests = 0;
  let conflict = "concurrent_idempotent_requests";
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get("Idempotency-Key"), "confirmation/fixture");
    return ++requests === 1 || conflict === "invalid_idempotent_request"
      ? Response.json({ name: conflict }, { status: 409 })
      : new Response(null, { status: 200 });
  });
  const email = { from: "alerts@example.test", to: ["reader@example.test"], subject: "Confirm", html: "Confirm" };
  const waits: number[] = [];
  const wait = async (ms: number) => { waits.push(ms); };
  await sendAlertEmail("fixture", "confirmation/fixture", email, wait);
  assert.equal(requests, 2);
  assert.deepEqual(waits, [500]);

  conflict = "invalid_idempotent_request";
  await assert.rejects(sendAlertEmail("fixture", "confirmation/fixture", email, wait), /HTTP 409/);
  assert.equal(requests, 3);
  assert.deepEqual(waits, [500]);
});

test("failed dispatch retries the same delivery key and records only accepted email", async (t) => {
  const token = "6d52957c-39cb-4442-be79-2ded8d403408";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T16:00:00Z") });
  const today = new Date().toISOString().slice(0, 10);
  const keys: Array<string | null> = [];
  const bodies: string[] = [];
  let accepted = false;
  let receiptWrites = 0;
  function queryResult(names: string[], values?: Array<string | null>, command = "SELECT") {
    return Response.json({
      fields: names.map((name) => ({ name, dataTypeID: 25 })),
      rows: values ? [values] : [],
      rowCount: values ? 1 : 0,
      command,
    });
  }
  const originalNeonFetch = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = originalNeonFetch; });
  neonConfig.fetchFunction = async (_url: string, options: RequestInit) => {
    const { query } = JSON.parse(String(options.body)) as { query: string };
    if (query.includes('from "user_alert_preferences"')) return queryResult([]);
    if (query.startsWith("select")) {
      assert.match(query, /confirmation_expires_at" is null/);
      return queryResult(
        ["id", "email", "ticker", "token", "name", "filing_type", "filing_date", "accession"],
        ["fixture", "reader@example.test", "ABC", token, "Example", "10-Q", today, "123"],
      );
    }
    if (query.includes("returning \"delivery_started_at\"")) {
      return queryResult(["delivery_started_at"], [new Date().toISOString()], "UPDATE");
    }
    assert.match(query, /set "last_notified_accession"/);
    receiptWrites++;
    if (receiptWrites === 1) throw new Error("Receipt write unavailable");
    return queryResult([], undefined, "UPDATE");
  };
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://api.resend.com/emails");
    keys.push(new Headers(options.headers).get("Idempotency-Key"));
    bodies.push(String(options.body));
    return new Response(null, { status: accepted ? 200 : 503 });
  });

  const options = {
    databaseUrl: "postgresql://fixture:fixture@fixture.example/database",
    resendKey: "fixture",
    siteUrl: "https://amber.example",
    wait: async () => {},
  };
  await assert.rejects(dispatchFilingAlerts(options), /1 filing alert deliveries need attention/);
  assert.equal(keys.length, 3);
  assert.equal(receiptWrites, 0);

  accepted = true;
  await dispatchFilingAlerts(options);
  assert.equal(receiptWrites, 2);
  assert.equal(keys.length, 4);
  assert.deepEqual(new Set(keys), new Set([`filing-alert/${token}/123`]));
  assert.equal(new Set(bodies).size, 1);
  assert.match(JSON.parse(bodies[0]).html, /action=unsubscribe/);
});

test("scheduled email dispatch fails when required configuration is missing", async () => {
  await assert.rejects(
    dispatchFilingAlerts({ databaseUrl: "postgresql://fixture:fixture@fixture.example/database", resendKey: "", requireConfig: true }),
    /requires RESEND_API_KEY/
  );
});

test("a failed digest recipient does not block later recipients or turn the job green", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T16:00:00Z") });
  const day = new Date().toISOString().slice(0, 10);
  const originalNeonFetch = neonConfig.fetchFunction;
  t.after(() => { neonConfig.fetchFunction = originalNeonFetch; });
  const receipts: unknown[] = [];
  let receiptAttempts = 0;
  function result(fields: string[], rows: unknown[][]) {
    return Response.json({ fields: fields.map((name) => ({ name, dataTypeID: 25 })), rows });
  }
  neonConfig.fetchFunction = async (_url: string, options: RequestInit) => {
    const { query, params } = JSON.parse(String(options.body));
    if (/from "(alert_subscriptions|user_valuation_presets|insider_trades)"/.test(query)) return result([], []);
    if (query.includes('from "user_alert_preferences"')) {
      return result([
        "user_id", "email", "email_verified", "include_filing_diffs", "include_form4_buys",
        "include_form8k", "include_valuation_triggers", "valuation_irr_threshold",
      ], [
        ["first", "first@example.test", true, true, false, false, false, 15],
        ["second", "second@example.test", true, true, false, false, false, 15],
      ]);
    }
    if (query.includes('from "user_watchlists"')) return result(["ticker"], [["NVDA"]]);
    if (query.includes('from "filing_diffs"')) {
      return result(["ticker", "filing_type", "filing_date", "headline", "summary", "materiality"],
        [["NVDA", "10-Q", day, "Filing", "Filing summary", "High"]]);
    }
    assert.match(query, /update "user_alert_preferences" set "last_digest_sent_at"/);
    if (++receiptAttempts === 1) throw new Error("Receipt write unavailable");
    receipts.push(params.at(-1));
    return result([], []);
  };

  const recipients: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://api.resend.com/emails");
    const [recipient] = JSON.parse(String(options.body)).to as string[];
    recipients.push(recipient);
    return new Response(null, { status: recipient === "first@example.test" ? 503 : 200 });
  });
  await assert.rejects(
    dispatchFilingAlerts({ databaseUrl: "postgresql://fixture:fixture@fixture.example/database", resendKey: "fixture", wait: async () => {} }),
    /1 watchlist digest failures need attention/
  );
  assert.deepEqual(recipients, ["first@example.test", "first@example.test", "first@example.test", "second@example.test"]);
  assert.deepEqual(receipts, ["second"]);
  assert.equal(receiptAttempts, 2);
});

test("only a send refused on every attempt is reported as rejected", async (t) => {
  const email = { from: "alerts@example.test", to: ["reader@example.test"], subject: "Filing", html: "Filing" };
  let statuses: number[] = [];
  t.mock.method(globalThis, "fetch", async () => {
    const status = statuses.shift();
    if (!status) throw new TypeError("connection lost");
    return new Response(null, { status });
  });
  const failure = async (responses: number[]) => {
    statuses = responses;
    return sendAlertEmail("fixture", "filing/fixture", email, async () => {}).then(() => null, (error: Error) => error);
  };

  assert.ok(await failure([422]) instanceof EmailRejectedError);
  assert.ok(await failure([429, 429, 429]) instanceof EmailRejectedError);
  assert.ok(!(await failure([503, 429, 429]) instanceof EmailRejectedError));
  assert.ok(!(await failure([0, 429, 422]) instanceof EmailRejectedError));
  assert.ok(!(await failure([409]) instanceof EmailRejectedError));
});

for (const { name, claimAgeHours, releases } of [
  { name: "a refused filing alert releases its claim for the next nightly run", claimAgeHours: 0, releases: 1 },
  { name: "a refusal keeps an older claim that may hide an accepted message", claimAgeHours: 2, releases: 0 },
]) {
  test(name, async (t) => {
    const originalNeonFetch = neonConfig.fetchFunction;
    t.after(() => { neonConfig.fetchFunction = originalNeonFetch; });
    let released = 0;
    const result = (fields: string[], rows: unknown[][]) =>
      Response.json({ fields: fields.map((field) => ({ name: field, dataTypeID: 25 })), rows });
    neonConfig.fetchFunction = async (_url: string, options: RequestInit) => {
      const { query, params } = JSON.parse(String(options.body));
      if (query.includes('returning "delivery_started_at"')) {
        return result(["delivery_started_at"], [[new Date(Date.now() - claimAgeHours * 3_600_000).toISOString()]]);
      }
      if (query.startsWith("select") && query.includes('from "alert_subscriptions"')) {
        return result(
          ["id", "email", "ticker", "token", "name", "filing_type", "filing_date", "accession"],
          [["fixture", "reader@example.test", "ABC", "token", "Example", "10-Q", "2026-12-21", "123"]],
        );
      }
      if (query.startsWith("update")) {
        assert.match(query, /set "delivery_accession" = \$1, "delivery_started_at" = \$2/);
        assert.deepEqual(params.slice(0, 2), [null, null]);
        released++;
      }
      return result([], []);
    };
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 422 }));
    await assert.rejects(
      dispatchFilingAlerts({ databaseUrl: "postgresql://fixture:fixture@fixture.example/database", resendKey: "fixture", wait: async () => {} }),
      /1 filing alert deliveries need attention/,
    );
    assert.equal(released, releases);
  });
}

import { sundaySignalWindow } from "../scripts/send-sunday-signal.ts";
import { renderWatchlistDigestHtml } from "../src/lib/alert-email.ts";

test("filing alert HTML embeds escaped Filing Diff Radar highlights and watchlist digests summarize truncation", () => {
  const alertHtml = renderFilingAlertHtml({
    companyName: "Acme & Co",
    ticker: "ACME",
    filingType: "10-K",
    filingDate: "2026-11-24",
    accession: "0001-26-000001",
    companyUrl: "https://amber.example/t/ACME",
    unsubscribeUrl: "https://amber.example/api/alerts/manage?action=unsubscribe&token=abc",
    highlights: [
      {
        materiality: "High",
        section: "Risk Factors",
        headline: "Customer concentration <increased>",
        summary: "Top customer rose to 28% of revenue.",
      },
    ],
  });
  assert.match(alertHtml, /FILING DIFF RADAR HIGHLIGHTS/);
  assert.match(alertHtml, /Acme &amp; Co/);
  assert.match(alertHtml, /Customer concentration &lt;increased&gt;/);

  const items = Array.from({ length: 17 }, (_, index) => ({
    ticker: "MSFT", kind: "8-K Event" as const, date: "2026-11-24", headline: `Event ${index + 1}`, detail: "Detail.",
  }));
  const render = (count: number) => renderWatchlistDigestHtml({
    dateLabel: "2026-11-25", siteUrl: "https://amber.example", items: items.slice(0, count),
  });
  assert.match(render(17), /17 new SEC signals/);
  assert.doesNotMatch(render(17), /Event 16/);
  assert.match(render(17), /2 more signals are not shown here/);
  assert.match(render(16), /1 more signal is not shown here/);
  assert.doesNotMatch(render(15), /not shown here/);
});

test("Sunday Signal delivery window holds Monday catch-up to Sunday's issue and rejects out-of-window live runs", () => {
  const issue = {
    issueDate: "2026-12-13",
    since: "2026-12-06",
    signupCutoff: "2026-12-13T16:00:00Z",
  };
  for (const time of ["2026-12-13T16:00Z", "2026-12-14T06:31:55Z", "2026-12-14T15:59:59.999Z"]) {
    assert.deepEqual(sundaySignalWindow(new Date(time)), issue);
  }
  for (const time of ["2026-12-13T15:59:59Z", "2026-12-14T16:00Z", "2026-12-15T06:31Z"]) {
    assert.throws(() => sundaySignalWindow(new Date(time)), /Sunday Signal delivery/);
  }
  assert.equal(sundaySignalWindow(new Date("2026-12-14T06:31Z"), true).issueDate, "2026-12-20");
});

test("filing alert subscriptions return 503 when email delivery is unconfigured", async (t) => {
  loadAppSource({
    "next/server": `export const NextResponse = { json: (body, init) => Response.json(body, init) };`,
    "@/db": `export const getDb = () => ({});`,
    "@/lib/auth": `export const getServerSession = async () => ({ user: { id: "reader", email: "reader@example.test", emailVerified: true } });`,
  });
  const previous = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previous;
  });
  const { POST } = await import("../src/app/api/alerts/route.ts");
  for (const data of [{ ticker: "AAPL" }, { scope: "watchlist" }]) {
    const response = await POST(new Request("https://amber.test/api/alerts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }));
    assert.equal(response.status, 503);
  }
});
