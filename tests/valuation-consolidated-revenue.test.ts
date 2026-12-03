import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("reconstructed earnings use the filed consolidated revenue in each comparable period", () => {
  const result = spawnSync("python3", ["-B", "-c", `
import runpy, xml.etree.ElementTree as E
verify = runpy.run_path("scripts/valuation-consolidated-revenue.py")["consolidated_statement_revenue"]
x = "{http://www.w3.org/1999/xlink}"
def link(edges):
    statement = E.Element("calculationLink")
    for label in {label for edge in edges for label in edge}:
        E.SubElement(statement, "loc", {x+"href":"#us-gaap_"+label,x+"label":label})
    for parent, child in edges:
        E.SubElement(statement, "calculationArc", {x+"from":parent,x+"to":child,"weight":"1"})
    return statement
parent = link([("Pretax","Revenues"),("Revenues","Contracts")])
tags = {"Revenues","Contracts"}
periods = {"current":{"start":"C","end":"D","revenue":6},"prior":{"start":"A","end":"B","revenue":5}}
facts = {("us-gaap_Revenues",("C","D")):{(22,0.5)}, ("us-gaap_Revenues",("A","B")):{(20,0.5)}}
fixed = verify(periods, [parent], facts, tags, "Pretax")
assert (fixed["current"]["revenue"],fixed["prior"]["revenue"],fixed["revenueTag"]) == (22,20,"Revenues")
assert periods["current"]["revenue"] == 6
assert verify(periods,[parent,link([("Pretax","Contracts")])],facts,tags,"Pretax") is None
assert verify(periods,[link([("Pretax","Revenues"),("Pretax","Contracts")])],facts,tags,"Pretax") is None
assert verify(periods,[parent],{},tags,"Pretax") is None
facts[("us-gaap_Revenues",("A","B"))].add((25,0.5))
assert verify(periods,[parent],facts,tags,"Pretax") is None
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
