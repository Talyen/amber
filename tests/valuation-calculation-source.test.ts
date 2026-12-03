import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("calculation capture follows the filing's schema for external and embedded calculations", () => {
  const result = spawnSync("python3", ["-B", "-c", `
import runpy
s = runpy.run_path('scripts/valuation-operating-calculations.py')
ns = 'xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:link="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink"'
def instance(name):
    return f'<xbrl {ns}><link:schemaRef xlink:href="{name}"/></xbrl>'.encode()
def schema(body):
    return f'<xsd:schema {ns}><xsd:annotation><xsd:appinfo>{body}</xsd:appinfo></xsd:annotation></xsd:schema>'.encode()
def ref(name):
    return f'<link:linkbaseRef xlink:href="{name}" xlink:role="http://www.xbrl.org/2003/role/calculationLinkbaseRef"/>'
base = 'https://www.sec.gov/Archives/edgar/data/1/000001/'
lookup = s['linked_calculation']
links = f'<link:linkbase {ns}><link:calculationLink/></link:linkbase>'
files = {base+'issuer.xsd':schema(ref('issuer_cal.xml')), base+'issuer_cal.xml':links.encode()}
assert lookup(instance('issuer.xsd'),base,files.get) == (base+'issuer_cal.xml',links.encode())
files[base+'issuer.xsd'] = schema(links)
assert lookup(instance('issuer.xsd'),base,files.get) == (base+'issuer.xsd',schema(links))
for body in (ref('one.xml')+ref('two.xml'), links+ref('issuer_cal.xml'), ref('../other.xml'), ''):
    files[base+'issuer.xsd'] = schema(body)
    assert lookup(instance('issuer.xsd'),base,files.get) is None
assert lookup(instance('../other.xsd'), base, lambda _: 1/0) is None
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
