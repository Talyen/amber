import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";
import { reviewMaturedCohorts, sameIssuerCashHorizons } from "../scripts/valuation-research-public-matured-review.ts";

// Synthetic inputs and expected output were captured from the canonical e67d9eb
// research reviewer, then independently compared before retaining these cases.
const fixture = (name: string) => JSON.parse(gunzipSync(readFileSync(new URL(`./fixtures/${name}.json.gz`, import.meta.url))).toString());
for (const name of ["public-matured-ranking-parity", "public-matured-fundamental-parity"]) {
  test(`extracted matured reporting reproduces canonical ${name}`, () => {
    const { input, calendar, expected } = fixture(name);
    const actual = reviewMaturedCohorts({ ...input, calendar: new ResearchCalendar(calendar.sessions, calendar.from, calendar.through) });
    assert.deepEqual(actual, expected);
    if (name.includes("ranking")) {
      assert.ok(actual.pairedEvidence.some((row) => row.publicResearchRankings?.length && row.publicBenchmarkComparisons?.length));
    } else assert.ok(actual.pairedEvidence.some((row) => row.cohortsWithSizeEvidence));
  });
}
test("extracted same-issuer cash horizon comparison reproduces canonical output", () => {
  const { left, right, expected } = fixture("public-matured-cash-parity");
  assert.deepEqual(sameIssuerCashHorizons(left, right), expected);
});
