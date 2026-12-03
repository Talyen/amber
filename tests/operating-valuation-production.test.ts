import assert from "node:assert/strict";
import { test } from "node:test";
import publishedBook from "../src/data/generated/operating-valuation.json" with { type: "json" };
import { getOperatingCompanyShadow } from "../src/lib/operating-valuation/company-shadow.ts";

test("the published operating estimates load in production without a database or preview directory", () => {
  const environment = process.env as Record<string, string | undefined>;
  const priorNodeEnv = environment.NODE_ENV;
  const priorDirectory = process.env.AMBER_OPERATING_PREVIEW_DIR;
  environment.NODE_ENV = "production";
  process.env.AMBER_OPERATING_PREVIEW_DIR = "/unused/production-preview";
  try {
    assert.ok(publishedBook.valued.length > 0);
    for (const expected of publishedBook.valued) {
      const actual = getOperatingCompanyShadow(expected.ticker.toLowerCase(), Number(expected.issuerId));
      assert.equal(actual?.status, "valued");
      assert.equal(actual.formationSession, publishedBook.formationSession);
      assert.equal(actual.cutoffUtc, publishedBook.cutoffUtc);
      assert.deepEqual(actual.targets, expected.targets);
      assert.equal(getOperatingCompanyShadow(expected.ticker, "9999999999"), undefined);
    }
    assert.equal(getOperatingCompanyShadow("NVDA", null), undefined);
    assert.equal(getOperatingCompanyShadow("MISSING", 1045810), undefined);
    const nvidia = getOperatingCompanyShadow("NVDA", 1045810);
    assert.equal(nvidia?.status, "valued");
    assert.equal(nvidia.targets.find(target => target.years === 5)?.method, "cappedBlend");
  } finally {
    if (priorNodeEnv === undefined) delete environment.NODE_ENV;
    else environment.NODE_ENV = priorNodeEnv;
    if (priorDirectory === undefined) delete process.env.AMBER_OPERATING_PREVIEW_DIR;
    else process.env.AMBER_OPERATING_PREVIEW_DIR = priorDirectory;
  }
});
