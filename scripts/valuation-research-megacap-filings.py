"""Read the original share counts and two missing facts from filed XBRL."""

import json
import runpy
from datetime import date
from pathlib import Path
from sys import argv
from xml.etree import ElementTree as ET

CLASSES = ("CommonClassAMember", "CommonClassBMember", "CapitalClassCMember")


def values(root, tag, start, end, member=None, unit=None):
    def context_matches(context):
        period = context.find("{*}period")
        assert period is not None
        dims = context.findall(".//{*}explicitMember")
        if member is None:
            shares = context.find(".//{*}segment") is None and context.find(".//{*}scenario") is None
        else:
            shares = len(dims) == 1 and dims[0].attrib["dimension"].split(":")[-1] == "StatementClassOfStockAxis" and dims[0].text.split(":")[-1] == member
        return shares and period.findtext("{*}startDate") == start and (
            period.findtext("{*}endDate") if start else period.findtext("{*}instant")
        ) == end

    contexts = {c.attrib["id"] for c in root.findall("{*}context") if context_matches(c)}
    units = {u.attrib["id"] for u in root.findall("{*}unit") if u.findtext("{*}measure", "").split(":")[-1] == unit}
    return {int(n.text) if unit else n.text for n in root.findall("{*}" + tag)
            if n.attrib["contextRef"] in contexts and (not unit or n.get("unitRef") in units)}


def read_filing(path, cik, period, mode):
    root = ET.parse(path).getroot()
    assert {n.text for n in root.findall("{*}EntityCentralIndexKey")} == {cik}
    assert {n.text for n in root.findall("{*}DocumentPeriodEndDate")} == {period}
    assert {n.text for n in root.findall("{*}DocumentType")} == {"10-Q" if mode == "quarter" else "10-K"}
    spans = sorted({(c.findtext("{*}period/{*}startDate"), c.findtext("{*}period/{*}endDate"))
                    for c in root.findall("{*}context") if c.find("{*}period/{*}startDate") is not None})
    additions, shares = [], {}
    for start, end in spans:
        days = (date.fromisoformat(end) - date.fromisoformat(start)).days
        if cik == "0001045810" and (mode == "annual" and end == period and 330 <= days <= 400
                                       or mode == "quarter" and 150 <= days <= 220 and end[:4] in (period[:4], str(int(period[:4])-1))):
            capex = values(root, "PurchasesOfPropertyAndEquipmentAndIntangibleAssets", start, end, unit="USD")
            if capex:
                item, = capex
                additions.append({"field": "capex", "start": start, "end": end, "value": item})
        if cik == "0001652044" and end == period and (330 <= days <= 400 if mode == "annual" else 70 <= days <= 110):
            diluted = [values(root, "WeightedAverageNumberOfDilutedSharesOutstanding", start, end, member, "shares") for member in CLASSES]
            if all(diluted):
                # Class A already includes the assumed conversion of Class B.
                a, _, c = [next(iter(items)) for items in diluted]
                assert all(len(items) == 1 for items in diluted)
                additions.append({"field": "dilutedShares", "start": start, "end": end, "value": a + c})
    if mode == "quarter":
        cover_tag = "EntityCommonStockSharesOutstanding"
        for item in root.findall("{*}" + cover_tag):
            cover = root.find("{*}context[@id='" + item.attrib["contextRef"] + "']")
            instant = cover.findtext("{*}period/{*}instant")
            if not instant or instant < period:
                continue
            member = cover.find(".//{*}explicitMember")
            label = "common" if member is None else member.text.split(":")[-1]
            shares.setdefault(label, set()).add((instant, int(item.text)))
        assert shares.keys() == ({"common"} if cik == "0001045810" else set(CLASSES))
        shares = {member: next(iter(records)) for member, records in shares.items() if len(records) == 1}
        assert len(shares) == (1 if cik == "0001045810" else 3)
        assert len({day for day, count in shares.values() if count > 0}) == 1
    expected = 2 if mode == "quarter" and cik == "0001045810" else 1
    assert len(additions) == expected
    print(json.dumps({"additions": additions, "shares": shares}))


def formation_marks(directory, *ids):
    reader = runpy.run_path(str(Path(__file__).with_name("valuation-research-cta-price-screen.py")))["fund_marks"]
    spy = reader(directory / "spy-sept.xml", "2023-09-30", "0000884394")
    ivv = reader(directory / "ivv-sept.xml", "2023-09-30", "0001100663")
    assert all(spy[key] == ivv[key] and spy[key] > 0 for key in ids)
    print(json.dumps({key: float(spy[key]) for key in ids}))


if __name__ == "__main__":
    if argv[1] == "--marks":
        formation_marks(Path(argv[2]), *argv[3:])
    else:
        read_filing(Path(argv[1]), *argv[2:])
