import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { sha256 } from "../scripts/valuation-research-engine-archive.ts";
import { scorePublicCheckpointReplay } from "../scripts/valuation-research-public-checkpoint-replay.ts";
import { ResearchCalendar } from "../scripts/valuation-research-time.ts";

// Each synthetic case is captured from the canonical e67d9eb scorer and
// independently compared to the replay before publication of the fixture.
for (const horizon of [3, 5, 7, "sec"]) test(`public checkpoint replay matches canonical year ${horizon}`, () => {
  const { input, calendar, objects, expected } = JSON.parse(gunzipSync(readFileSync(
    new URL(`./fixtures/public-checkpoint-replay-${horizon}.json.gz`, import.meta.url))).toString());
  const findRetainedRaw = (hash: string) => {
    assert.ok(Object.hasOwn(objects, hash), `Missing fixture object ${hash}`);
    const bytes = Buffer.from(objects[hash], "base64");
    assert.equal(sha256(bytes), hash);
    return bytes;
  };
  const actual = scorePublicCheckpointReplay({ ...input, calendar: new ResearchCalendar(calendar.sessions, calendar.from, calendar.through),
    directory: "", retainRaw: sha256, findRetainedRaw });
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);
  if (horizon === "sec") assert.equal(actual.fundamentals?.cashFlowPerShare.paired, 1);
  else assert.ok(actual.actualCoveragePortfolioWealth);
});
