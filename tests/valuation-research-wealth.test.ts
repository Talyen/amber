import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scoreFrozenPilot } from "../scripts/valuation-research-outcomes.ts";
import { holdingWealth, summarizeSelectedWealth, type CorporateAction, type VerifiedQuote } from "../scripts/valuation-research-wealth.ts";

const quote = (session: string, close: number): VerifiedQuote => ({ session, close, source: "fixture" });

test("a frozen portfolio starts after entry-day actions and carries split, successor, and cash wealth", () => {
  const wealth = holdingWealth({
    securityId: "A", scheduledEntry: "2020-07-01", scheduledExit: "2025-07-01",
    fill: quote("2020-07-01", 100), fillStatus: "filled",
    actions: [
      { type: "dividend", securityId: "A", session: "2020-07-01", amount: 10, reinvestAt: quote("2020-07-01", 100), source: "fixture" },
      { type: "split", securityId: "A", session: "2020-09-01", newPerOld: 2, source: "fixture" },
      { type: "distribution", securityId: "A", session: "2021-09-01", childId: "B", sharesPerParent: 1, source: "fixture" },
      { type: "exit", securityId: "A", session: "2022-09-01", cash: {
        dollarsPerOld: 90, receivedDate: "2022-09-01", benchmarkAtReceipt: quote("2022-09-02", 100),
      }, source: "fixture" },
    ],
    endQuotes: new Map([["B", quote("2025-07-01", 50)]]), benchmarkEnd: quote("2025-07-01", 150),
    nextSessionAfterReceipt: (date) => date === "2022-09-01" ? "2022-09-02" : null,
    costsBps: { entry: 10, exit: 10, reinvestment: 5 },
  });
  assert.equal(wealth.status, "observed");
  assert.ok(wealth.net! < wealth.gross!);
  assert.ok(Math.abs(wealth.gross! - 3.7) < 1e-12);
});

test("merger cash requires receipt evidence and a later benchmark close", () => {
  const replay = (cash: Extract<CorporateAction, { type: "exit" }>["cash"], closedWithoutRecovery?: true) =>
    holdingWealth({ securityId: "A", scheduledEntry: "2020-07-01", scheduledExit: "2025-07-01",
      fill: quote("2020-07-01", 100), fillStatus: "filled",
      actions: [{ type: "exit", securityId: "A", session: "2022-09-01", source: "fixture", cash, closedWithoutRecovery }],
      endQuotes: new Map(), benchmarkEnd: quote("2025-07-01", 200), costsBps: { entry: 0, exit: 0, reinvestment: 0 },
      nextSessionAfterReceipt: (date) => date === "2022-09-01" ? "2022-09-02" : null });

  const benchmarkAtReceipt = quote("2022-09-02", 125);
  const unverified = { status: "unresolved", reason: "unverified-cash-exit", gross: null, net: null };
  assert.deepEqual(replay({ dollarsPerOld: 125, benchmarkAtReceipt }), unverified);
  assert.deepEqual(replay({ dollarsPerOld: 125, receivedDate: "2022-09-02", benchmarkAtReceipt }), unverified);
  assert.deepEqual(replay({ dollarsPerOld: 125, receivedDate: "2022-09-01", benchmarkAtReceipt: quote("2022-09-06", 125) }), unverified);
  assert.deepEqual(replay({ dollarsPerOld: 125, receivedDate: "2025-07-01" }), { status: "observed", gross: 1.25, net: 1.25 });
  assert.deepEqual(replay({ dollarsPerOld: 125, receivedDate: "2022-09-01", benchmarkAtReceipt }, true),
    { status: "unresolved", reason: "conflicting-exit-recovery", gross: null, net: null });
  assert.deepEqual(replay(undefined, true), { status: "observed", gross: 0, net: 0 });
});

test("unresolved securities retain their full intended weights", () => {
  const weights = [{ securityId: "A", weight: 0.5 }, { securityId: "B", weight: 0.5 }];
  const wealth = { status: "observed", gross: 2, net: 1.99 } as const;
  const result = summarizeSelectedWealth(weights, new Map([["A", wealth]]));
  assert.equal(result.knownGrossContribution, 1);
  assert.equal(result.observedWeight, 0.5);
  assert.equal(result.unresolvedWeight, 0.5);
  assert.equal(result.gross, null);
  assert.equal(weights[1].weight, 0.5);
});

test("historical cash outcomes match the registered benchmark and next exchange close", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "amber-cash-wealth-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const freeze = (name: string, value: unknown) => {
    const bytes = JSON.stringify(value);
    writeFileSync(join(dir, name), bytes);
    return createHash("sha256").update(bytes).digest("hex");
  };
  const decision = "2020-06-30";
  const entry = "2020-07-01";
  const receipt = "2021-01-07";
  const reinvestment = "2021-01-08";
  const forecastEnd = "2025-06-30";
  const exit = "2025-07-01";
  const instant = (date: string) => `${date}T20:00:00Z`;
  const manifest = freeze("manifest.json", {
    schemaVersion: 2, originalHoldings: 1,
    registrationSha256: freeze("registration.json", { decisionAt: instant(decision), scheduledEntryAt: instant(entry),
      forecastExitAt: instant(forecastEnd), portfolioExitAt: instant(exit), fund: { ticker: "SPY" } }),
    policySha256: freeze("policy.json", { wealth: { entryBps: 0, exitBps: 0, reinvestmentBps: 0 } }),
    artifacts: {
      "decisions.jsonl": freeze("decisions.jsonl", { securityId: "A", issuerId: "fixture", forecast: null }),
      "portfolios.json": freeze("portfolios.json", { reference: { intended: [{ securityId: "A", weight: 1 }] } }),
    },
  });
  const cash = { dollarsPerOld: 100, receivedDate: receipt, benchmarkAtReceipt: quote(reinvestment, 125) };
  const evidence = {
    schemaVersion: 2, decisionManifestSha256: manifest,
    exchangeSchedule: { from: decision, through: exit, source: "Fixture sessions",
      sessions: [decision, entry, receipt, reinvestment, forecastEnd, exit].map((date) => ({ date, closeAt: instant(date) })) },
    cashReinvestmentBenchmark: { id: "SPY", convention: "total-return-index", source: "Fixture total return",
      levels: [quote(reinvestment, 125), quote(exit, 150)] },
    rows: [{ securityId: "A", benchmarkGrowthFromExecution: 1.5, fromExecution: {
      status: "filled", entry: quote(entry, 100), endQuotes: {},
      actions: [{ type: "exit", session: receipt, securityId: "A", cash, source: "Fixture receipt" }],
    } }],
  };
  const score = () => {
    freeze("evidence.json", evidence);
    return scoreFrozenPilot(dir, join(dir, "registration.json"), join(dir, "policy.json"), join(dir, "evidence.json"));
  };
  assert.equal(score().strategies.reference.net, 1.2);
  cash.benchmarkAtReceipt = quote(reinvestment, 130);
  assert.equal(score().strategies.reference.unresolvedWeight, 1);
  cash.benchmarkAtReceipt = quote(exit, 150);
  assert.equal(score().rows[0].fromExecution.status, "unresolved");
});
