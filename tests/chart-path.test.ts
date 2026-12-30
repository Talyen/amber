import assert from "node:assert/strict";
import { test } from "node:test";
import { yearlyLinePath } from "../src/lib/chart-path.ts";

test("a yearly line breaks where a fiscal year is missing", () => {
  const points = [2017, 2022, 2023].map((year) => ({ year, x: year - 2017, y: 1 }));
  assert.equal(yearlyLinePath(points), "M 0.0 1.0 M 5.0 1.0 L 6.0 1.0");
  assert.equal(yearlyLinePath([]), "");
});
