import assert from "node:assert/strict";
import test from "node:test";
import { prefersMarkdown } from "../src/lib/http-accept.ts";

test("quoted parameters cannot override the actual Markdown quality", () => {
  assert.equal(prefersMarkdown('text/markdown;note="a;q=0;w";q=1, text/html;q=0.5', "text/html"), true);
  assert.equal(prefersMarkdown('text/markdown;note="a\\"b,c;q=1;w";q=0, text/html;q=0.5', "text/html"), false);
});
