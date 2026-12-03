"""Recover a diluted share count from a pinned original SEC statement."""

from datetime import datetime
from decimal import Decimal
from hashlib import sha256

from lxml import html

SHARES = "WeightedAverageNumberOfDilutedSharesOutstanding"


def matching_facts(document, context, name):
    return document.xpath('//*[@contextref=$context and @name=$name]', context=context, name="us-gaap:" + name)


def amount(node, unit, inferred_scale=None):
    definition, = node.getroottree().xpath('//*[@id=$id]', id=node.get("unitref"))
    measures = [(n.getparent().tag, n.text_content().strip()) for n in definition.iter("xbrli:measure")]
    if unit == "USD/share":
        assert measures == [("xbrli:unitnumerator", "iso4217:USD"), ("xbrli:unitdenominator", "xbrli:shares")]
    else:
        assert measures == [("xbrli:unit", unit)]
    text = node.text_content().strip().replace(",", "")
    number = Decimal(text)
    assert number.is_finite() and number > 0 and not node.get("sign")
    scale = inferred_scale if inferred_scale is not None else int(node.get("scale", "0"))
    return number.scaleb(scale), Decimal("0.5").scaleb(scale + number.as_tuple().exponent)


def values(document, context, tag, unit):
    result, = {amount(node, unit) for node in matching_facts(document, context, tag)}
    return result


def field(node, tag):
    return next((child.text_content().strip() for child in node.iter("xbrli:" + tag)), None)


def recover(folder, entry, issuer, filing, periods, series, net):
    assert filing["accession"] == entry["accession"] and filing["document"] == entry["document"]
    url = (f"https://www.sec.gov/Archives/edgar/data/{int(issuer)}/"
           f"{filing['accession'].replace('-', '')}/{filing['document']}")
    assert url == entry["sourceUrl"]
    raw = (folder / entry["document"]).read_bytes()
    assert sha256(raw).hexdigest() == entry["sha256"]
    document = html.fromstring(raw)
    for tag, expected in (("EntityCentralIndexKey", issuer), ("DocumentType", filing["form"])):
        assert {n.text_content().strip() for n in document.xpath('//*[@name=$name]', name="dei:" + tag)} == {expected}
    filed_period_ends = {
        datetime.strptime(" ".join(n.text_content().split()), "%B %d, %Y").date().isoformat()
        for n in document.xpath('//*[@name="dei:DocumentPeriodEndDate"]')
    }
    assert filed_period_ends == {filing["periodEnd"]}
    recovered = []
    member = entry["shareClassMember"]
    for key in ("current", "prior"):
        span = periods[key]
        expected_members = [("us-gaap:StatementClassOfStockAxis", member)] if member else []
        contexts = [
            node.get("id") for node in document.iter("xbrli:context")
            if field(node, "identifier") == issuer and not list(node.iter("xbrli:scenario", "xbrldi:typedmember"))
            and field(node, "startdate") == span["start"] and field(node, "enddate") == span["end"]
            and [(n.get("dimension"), n.text_content().strip()) for n in node.iter("xbrldi:explicitmember")] == expected_members
            and matching_facts(document, node.get("id"), SHARES)
        ]
        context, = contexts
        inferred_scale = None
        previous = {f["val"] for f in series if f["accn"] == filing["accession"]
                    and f.get("start") == span["start"] and f["end"] == span["end"]}
        if entry["reportedSharesWithoutXbrlScale"]:
            inferred_scale = 6
            for node in matching_facts(document, context, SHARES):
                table, = [t for t in node.iterancestors("table")]
                assert node.get("scale") is None and "in millions, except per share data" in " ".join(table.text_content().lower().split())
            assert previous == {float(amount(node, "xbrli:shares")[0]) for node in matching_facts(document, context, SHARES)}
        else:
            assert not previous
        (shares, rounding), = {amount(node, "xbrli:shares", inferred_scale) for node in matching_facts(document, context, SHARES)}
        assert shares == int(shares)
        eps, eps_rounding = values(document, context, "EarningsPerShareDiluted", "USD/share")
        income_tag = "NetIncomeLossAvailableToCommonStockholdersDiluted" if member else "NetIncomeLoss"
        income, income_rounding = values(document, context, income_tag, "iso4217:USD")
        if key == "current":
            assert income == net
        assert (income - income_rounding) / (shares + rounding) <= eps + eps_rounding
        assert (income + income_rounding) / (shares - rounding) >= eps - eps_rounding
        recovered.append({"accn": filing["accession"], "filed": filing["filed"], "start": span["start"],
                          "end": span["end"], "val": int(shares)})
    unchanged = [f for f in series if not any(
        f["accn"] == r["accn"] and f.get("start") == r["start"] and f["end"] == r["end"] for r in recovered)]
    return unchanged + recovered
