import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

test("reconstructs operating income only from unique values in the accepted filing", () => {
  const source = String.raw`
import json, runpy
m = runpy.run_path("scripts/valuation-reconcile-operating-income.py")
f = {"accession": "current", "filed": "2026-11-01"}
def fact(value, accn="current", start="2026-07-01", end="2026-09-30", filed="2026-11-01"):
    return {"accn": accn, "filed": filed, "start": start, "end": end, "val": value}
def tree(pretax, nonoperating):
    return {m["PRETAX"]: {"units": {"USD": pretax}}, m["NONOPERATING"]: {"units": {"USD": nonoperating}}}
reconcile = lambda tree, filing: m["reconcile_recipe"](tree, filing, m["RECIPES"][0][1])
# Lilly's quarter reports 8.406bn of pretax income and a 0.202bn net nonoperating loss.
base = tree([fact(8406000000)], [fact(-202000000)])
assert reconcile(base, f)[0]["val"] == 8608000000
# A competing value in the same filing is ambiguous. Facts from a later filing are never used.
assert reconcile(tree([fact(8406000000), fact(1)], [fact(-202000000)]), f) == []
assert reconcile(tree([fact(8406000000)], [fact(-202000000, accn="future")]), f) == []
assert reconcile(tree([fact(8406000000)], [fact(-202000000, filed="2026-11-02")]), f) == []
assert reconcile(tree([fact(8406000000)], []), f) == []
# An issuer-supplied operating income must agree with the reconstructed value.
base["OperatingIncomeLoss"] = {"units": {"USD": [fact(8608000000)]}}
assert reconcile(base, f)[0]["val"] == 8608000000
base["OperatingIncomeLoss"] = {"units": {"USD": [fact(1)]}}
assert reconcile(base, f) == []
# Matching quarter and year-to-date periods remain distinct.
q = fact(8406000000)
ytd = fact(26503000000, start="2026-01-01")
nq = fact(-202000000)
nytd = fact(2000000, start="2026-01-01")
assert sorted(r["val"] for r in reconcile(tree([q, ytd], [nq, nytd]), f)) == [8608000000, 26501000000]
# Merck reports all three nonoperating components separately.
components = tree([fact(5559000000)], [])
components[m["OTHER_NONOPERATING"]] = {"units": {"USD": [fact(-27000000)]}}
components[m["INTEREST_INCOME"]] = {"units": {"USD": [fact(52000000)]}}
components[m["INTEREST_EXPENSE"]] = {"units": {"USD": [fact(546000000)]}}
assert m["reconcile_recipe"](components, f, m["RECIPES"][1][1])[0]["val"] == 6080000000
del components[m["INTEREST_INCOME"]]
assert m["reconcile_recipe"](components, f, m["RECIPES"][1][1]) == []
print(json.dumps({"ok": True}))
`;
  const result = execFileSync("python3", ["-c", source], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(result), { ok: true });
});
