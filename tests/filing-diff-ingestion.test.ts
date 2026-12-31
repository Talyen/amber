import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { extractFilingDiffs } from "../scripts/extract-filing-diffs.ts";
import { tempDir } from "./helpers/temp-dir.ts";

test("no-change filings free the processing budget on later runs and failed filings retry", async (t) => {
  const directory = tempDir(t, "amber-filing-diffs-");
  await writeFile(join(directory, "companies.json"), JSON.stringify([
    { ticker: "AAA", cik: "1", name: "First issuer", marketCap: 200, filingDiffs: [] },
    { ticker: "BBB", cik: "2", name: "Second issuer", marketCap: 100, filingDiffs: [] },
  ]));

  const filingRequests: string[] = [];
  let secondSubmissionsAvailable = false;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/submissions/")) {
      const cik = url.endsWith("0000000001.json") ? 1 : 2;
      if (cik === 2 && !secondSubmissionsAvailable) return new Response("invalid JSON");
      return Response.json({
        filings: { recent: {
          form: ["10-K", "10-K"],
          accessionNumber: [`000000000${cik}-26-000001`, `000000000${cik}-25-000001`],
          filingDate: ["2026-02-01", "2025-02-01"],
          primaryDocument: ["latest.htm", "prior.htm"],
        } },
      });
    }
    filingRequests.push(url);
    return new Response("<h2>Item 1A. Risk Factors</h2><p>Identical text in both years.</p>");
  });

  const options = { directory, databaseUrl: "", maxTickers: 1, pauseMs: 0 };
  const readCache = async () => JSON.parse(await readFile(join(directory, "filing-diffs-cache.json"), "utf8"));
  await extractFilingDiffs(options);
  assert.equal(filingRequests.length, 2);
  assert.deepEqual((await readCache()).AAA.diffs, []);

  await extractFilingDiffs(options);
  assert.equal(filingRequests.length, 2);
  assert.equal((await readCache()).BBB, undefined);

  secondSubmissionsAvailable = true;
  await extractFilingDiffs(options);
  assert.equal(filingRequests.length, 4);
  assert.ok(filingRequests.slice(2).every((url) => url.includes("/data/2/")));
  assert.deepEqual((await readCache()).BBB.diffs, []);
});

test("a missed prior section does not publish unchanged prose or cache the comparison", async (t) => {
  const directory = tempDir(t, "amber-filing-diffs-");
  await writeFile(join(directory, "companies.json"), JSON.stringify([
    { ticker: "ABC", cik: "1", name: "Example", marketCap: 100, filingDiffs: [] },
  ]));

  const paragraph = "Our suppliers remain exposed to export controls, tariffs, and technology restrictions across several jurisdictions, which could materially disrupt semiconductor manufacturing, procurement schedules, inventory commitments, and contractual delivery obligations.";
  let priorHeading = "Risk Factors";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/submissions/")) {
      return Response.json({ filings: { recent: {
        form: ["10-K", "10-K"],
        accessionNumber: ["0000000001-26-000001", "0000000001-25-000001"],
        filingDate: ["2026-02-01", "2025-02-01"],
        primaryDocument: ["latest.htm", "prior.htm"],
      } } });
    }
    const heading = url.endsWith("prior.htm") ? priorHeading : "Item 1A. Risk Factors";
    return new Response(`<h2>${heading}</h2><p>${paragraph}</p>`);
  });

  const cache = async () => JSON.parse(await readFile(join(directory, "filing-diffs-cache.json"), "utf8"));
  await extractFilingDiffs({ directory, databaseUrl: "" });
  assert.equal((await cache()).ABC, undefined);

  priorHeading = "Item 1A. Risk Factors";
  await extractFilingDiffs({ directory, databaseUrl: "" });
  assert.deepEqual((await cache()).ABC.diffs, []);
});

test("extracts 10-Q prose diffs when a 10-Q is newer than the latest 10-K", async (t) => {
  const directory = tempDir(t, "amber-filing-diffs-10q-");
  await writeFile(join(directory, "companies.json"), JSON.stringify([
    { ticker: "QCO", cik: "3", name: "Quarterly Corp", marketCap: 500, filingDiffs: [] },
  ]));

  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/submissions/")) {
      return Response.json({
        filings: {
          recent: {
            form: ["10-Q", "10-Q", "10-K", "10-K"],
            accessionNumber: [
              "0000000003-26-000003",
              "0000000003-26-000002",
              "0000000003-26-000001",
              "0000000003-25-000001",
            ],
            filingDate: ["2026-08-05", "2026-05-05", "2026-02-01", "2025-02-01"],
            primaryDocument: ["q2.htm", "q1.htm", "k26.htm", "k25.htm"],
          },
        },
      });
    }
    if (url.endsWith("q2.htm")) {
      return new Response(
        "<h2>Item 2. Management's Discussion</h2><p>During the quarter we experienced substantial tariff and supply chain disruption across our primary contract manufacturing facilities in Southeast Asia, increasing component procurement costs and compressing gross margins across our flagship enterprise hardware lines.</p>"
      );
    }
    return new Response(
      "<h2>Item 2. Management's Discussion</h2><p>Operations during the prior quarter remained stable with predictable fulfillment schedules, balanced inventory levels, and steady commercial demand across North American enterprise accounts.</p>"
    );
  });

  await extractFilingDiffs({ directory, databaseUrl: "" });
  const cacheData = JSON.parse(await readFile(join(directory, "filing-diffs-cache.json"), "utf8"));
  assert.equal(cacheData.QCO.accessionNumber, "0000000003-26-000003");
  assert.equal(cacheData.QCO.diffs.length, 1);
  assert.equal(cacheData.QCO.diffs[0].filingType, "10-Q");
  assert.match(cacheData.QCO.diffs[0].section, /Item 2: MD&A/);
});

test("a cross-reference before the body heading does not become the risk section", async (t) => {
  const directory = tempDir(t, "amber-filing-diffs-crossref-");
  await writeFile(join(directory, "companies.json"), JSON.stringify([
    { ticker: "XREF", cik: "4", name: "Cross Reference", marketCap: 500, filingDiffs: [] },
  ]));

  const businessProse = "Our newly launched platform offers customers integrated analytics, liquidity management, payment authorization, merchant onboarding, fraud screening, reporting dashboards and developer tooling across every supported region. ";
  const tariffRisk = "Recently announced tariff measures covering imported semiconductor components could materially increase procurement costs, compress gross margins, delay customer shipments and require renegotiation of long-term supplier commitments.";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("/submissions/")) {
      return Response.json({ filings: { recent: {
        form: ["10-K", "10-K"],
        accessionNumber: ["0000000004-26-000001", "0000000004-25-000001"],
        filingDate: ["2026-02-01", "2025-02-01"],
        primaryDocument: ["latest.htm", "prior.htm"],
      } } });
    }
    const latest = !url.endsWith("prior.htm");
    const filler = Array.from({ length: 700 }, (_, index) => `<p>Business detail ${index}: ${"x".repeat(120)}</p>`).join("");
    return new Response(`
      <div>Item 1A: Risk Factors</div>
      <p>Actual results may differ, as described in Item 1A. Risk Factors of this report.</p>
      ${latest ? `<p>${businessProse}</p>` : ""}${filler}
      <h2>Item 1A &mdash; Risk Factors</h2>
      <p>${latest ? tariffRisk : "Our operations face ordinary competitive conditions."}</p>
    `);
  });

  await extractFilingDiffs({ directory, databaseUrl: "" });
  const [diff] = JSON.parse(await readFile(join(directory, "filing-diffs-cache.json"), "utf8")).XREF.diffs;
  assert.match(diff.currentExcerpt, /^Recently announced tariff measures/);
  assert.match(diff.headline, /^New tariff disclosure/);
});
