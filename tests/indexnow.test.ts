import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildIndexNowPayload, INDEXNOW_KEY } from "../src/lib/indexnow.ts";

describe("buildIndexNowPayload", () => {
  it("normalizes relative paths, deduplicates URLs, and rejects foreign hosts", () => {
    const payload = buildIndexNowPayload(
      [
        "/",
        "/feed",
        "https://amberstocks.com/feed",
        "rankings/highest-true-fcf-margin",
        "https://example.com/evil",
        "",
      ],
      "https://amberstocks.com",
      INDEXNOW_KEY,
    );

    assert.equal(payload.host, "amberstocks.com");
    assert.equal(payload.key, INDEXNOW_KEY);
    assert.equal(payload.keyLocation, `https://amberstocks.com/${INDEXNOW_KEY}.txt`);
    assert.deepEqual(payload.urlList, [
      "https://amberstocks.com/",
      "https://amberstocks.com/feed",
      "https://amberstocks.com/rankings/highest-true-fcf-margin",
    ]);
  });
});
