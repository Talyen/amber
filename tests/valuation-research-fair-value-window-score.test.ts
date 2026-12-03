import assert from "node:assert/strict";
import test from "node:test";
import { archivedPriceActionBasis, comparablePrice, type Mark } from "../scripts/valuation-research-fair-value-window-score.ts";

const issuer = { securityId: "class-a", issuerId: "issuer", formationClose: 100, marketCap: 200_000_000_000 };
const mark: Mark = { securityId: "class-a", formationClose: 100, terminalClose: 75,
  formationSourceSha256: "a".repeat(64), terminalSourceSha256: "b".repeat(64), terminalCheckSha256: "c".repeat(64) };
const formation = "2021-03-31", through = "2024-03-28";
const path = (actions: object[]) => ({ securityId: "class-a", terminalClassCorroborated: true, reason: null,
  fromDecision: { status: "filled", entry: { session: "2020-06-30", close: 95, source: "archive" },
    actions, endQuotes: { "class-a": { session: "2025-06-30", close: 80, source: "archive" } } } }) as
  unknown as Parameters<typeof comparablePrice>[1];
const split = (session: string) => ({ type: "split", securityId: "class-a", session, newPerOld: 2, source: "issuer" });

test("only in-window verified splits convert terminal price", () => {
  const result = comparablePrice(issuer, path([split("2020-12-01"), split("2022-06-01"), split("2025-01-01")]),
    mark, formation, through, () => true);
  assert.deepEqual(result, { price: 150, reason: "observed", split: true });
});

test("an action-only screen rejects incomplete archive windows and retains the original share basis", () => {
  const laterFormation = "2022-06-30";
  const terminal = "2025-06-30";
  const original = path([split("2021-01-01"), split(laterFormation), split(terminal)]);
  const basis = archivedPriceActionBasis(original, issuer.securityId, laterFormation, terminal);
  assert.deepEqual(basis, { factor: 2, reason: "qualified-action-path", split: true });
  assert.throws(() => archivedPriceActionBasis(original, issuer.securityId, laterFormation, "2025-07-01"), /full interval/);
  assert.equal(archivedPriceActionBasis(original, "different-class", laterFormation, terminal).reason, "missing-original-action-path");
});

test("withholds interval distributions, missing original path, missing marks and mismatched formation", () => {
  assert.equal(comparablePrice(issuer, path([{ type: "distribution", securityId: "class-a", session: "2023-01-01" }]),
    mark, formation, through, () => true).reason, "in-window-exit-or-distribution");
  assert.equal(comparablePrice(issuer, path([{ type: "exit", securityId: "class-a", session: "2022-01-01" }]),
    mark, formation, through, () => true).reason, "in-window-exit-or-distribution");
  assert.equal(comparablePrice(issuer, path([{ type: "exit", securityId: "class-a", session: "2020-12-01" }]),
    mark, formation, through, () => true).reason, "original-class-exited-before-formation");
  assert.equal(comparablePrice(issuer, undefined, mark, formation, through, () => true).reason, "missing-original-action-path");
  assert.equal(comparablePrice(issuer, path([]), undefined, formation, through, () => true).reason, "missing-qualified-market");
  assert.equal(comparablePrice(issuer, path([]), { ...mark, formationClose: 99 }, formation, through, () => true).reason,
    "formation-or-terminal-price-mismatch");
  assert.equal(comparablePrice(issuer, path([]), mark, formation, through, () => false).reason, "missing-source-object");
  assert.throws(() => comparablePrice(issuer, path([]), { ...mark, terminalCheckSha256: mark.terminalSourceSha256 },
    formation, through, () => true), /distinct source/);
});
