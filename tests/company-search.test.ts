import assert from "node:assert/strict";
import { test } from "node:test";
import { searchCompanies } from "../src/lib/company-search.ts";

test("puts an exact ticker first even when larger prefix matches would fill the results", () => {
  const dell = { ticker: "DELL", name: "Dell Technologies", sector: "Technology", marketCap: 250 };
  const deere = { ticker: "DE", name: "Deere", sector: "Industrials", marketCap: 100 };
  const entries = [dell, deere];

  assert.deepEqual(searchCompanies(entries, " de ", 1), [deere]);
  assert.deepEqual(searchCompanies(entries, "", 2), [dell, deere]);
  assert.deepEqual(searchCompanies(entries, "industrials", 2), [deere]);
  assert.deepEqual(entries, [dell, deere]);
});

test("typographic apostrophes in pasted company names match the stock picker", () => {
  const company = { ticker: "ORLY", name: "O'Reilly Automotive Inc.", sector: "Retail" };
  assert.deepEqual(searchCompanies([company], "O’Reilly", 1), [company]);
});
