"""Capture a reviewed earnings exhibit and reconcile common equity for two multi-class issuers."""
from datetime import date, datetime
import gzip
import hashlib
import json
from pathlib import Path
import runpy
from xml.etree import ElementTree as ET

SCRIPTS = Path(__file__).resolve().parent
PUBLIC = runpy.run_path(str(SCRIPTS / "valuation-research-company-public-packet.py"))
PRICE = runpy.run_path(str(SCRIPTS / "valuation-share-basis.py"))["price_mark"]
NVDA = {"ticker": "NVDA", "issuerId": "0001045810", "accession": "0001045810-26-000088",
        "file": "nvidia-2026-11-17.htm", "filed": "2026-11-17", "periodEnd": "2026-10-25",
        "priorPeriodEnd": "2025-10-26", "periodDays": 91,
        "url": "https://www.sec.gov/Archives/edgar/data/1045810/000104581026000088/q3fy27pr.htm",
        "sha256": "8563123e4e2e2f5d52c194d3b8d31b3d185a708a9461cb57be949dd542e0c323"}
META_OFFER = "https://www.sec.gov/Archives/edgar/data/1326801/000119312526438017/d183592d8k.htm"
META_OFFER_HASH = "217fe89a2d0b3437da658b87fd80609ae911250ddb1adc7720e7bc3178f30404"
REVIEWED = {"GOOGL": ("0001652044", {"GOOGL", "GOOG", "GOOGM", "GOOGN"}),
            "META": ("0001326801", {"META", "METAM"})}


def newest_release(catalog, cutoff):
    recent = catalog["filings"]["recent"]
    for form, items, acc, accepted in zip(*(recent[k] for k in ("form", "items", "accessionNumber", "acceptanceDateTime")), strict=True):
        if form in ("8-K", "8-K/A") and "2.02" in items.split(",") and datetime.fromisoformat(accepted.replace("Z", "+00:00")) < cutoff:
            return acc


def capture(packet):
    public = packet / "public"
    path = public / "capture.json"
    m = json.loads(path.read_bytes())
    src = PUBLIC["PublicSources"]()
    cutoff = datetime.fromisoformat(m["cutoffUtc"])
    names = {r["ticker"]: r["cik"] for r in json.loads((packet / "roster.json").read_bytes())}
    for ticker, name, url, digest in [("NVDA", NVDA["file"], NVDA["url"], NVDA["sha256"]),
                                      ("META", "meta-preferred.htm", META_OFFER, META_OFFER_HASH)]:
        if ticker not in names:
            continue
        if ticker == "NVDA":
            catalog = json.loads(gzip.decompress((public / f"catalogs/{names[ticker]}.json.gz").read_bytes()))
            if newest_release(catalog, cutoff) != NVDA["accession"]:
                continue
        data = gzip.decompress((SCRIPTS.parent / "research/valuation/reviewed-filings" / (name + ".gz")).read_bytes())
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"Reviewed exhibit changed for {ticker}")
        (public / name).write_bytes(data)
        m["files"][name] = {"url": url, "sha256": digest}
    if names.get("GOOGL") == REVIEWED["GOOGL"][0]:
        url = PUBLIC["quote_url"]("GOOG", m["formation"], 125)
        data, _, url = PUBLIC["capture_chart"](src, url, "GOOG", m["formation"])
        name = "chart/GOOG.json.gz"
        (public / name).write_bytes(gzip.compress(data, mtime=0))
        m["files"][name] = {"url": url, "sha256": hashlib.sha256(data).hexdigest()}
    path.write_text(json.dumps(m, indent=2) + "\n")


def earnings(packet, manifest, row, catalog, filing, cutoff):
    if ((row["ticker"], row["cik"]) != (NVDA["ticker"], NVDA["issuerId"]) or not filing or
        newest_release(catalog, cutoff) != NVDA["accession"] or filing["periodEnd"] >= NVDA["periodEnd"] or
        not 0 <= (cutoff.date() - date.fromisoformat(NVDA["periodEnd"])).days <= 125 or
        manifest["files"].get(NVDA["file"], {}).get("sha256") != NVDA["sha256"]):
        return None
    evidence = {"formation": manifest["formation"], "sources": {k: v.get("sha256") for k,v in manifest["files"].items()},
                "withheld": [{"issuerId": row["cik"], "ticker": row["ticker"], "reason": "periodic-filing-not-current", "filing": filing}]}
    build_release = runpy.run_path(str(SCRIPTS / "valuation-research-company-decision.py"))["build_release"]
    return build_release(NVDA, evidence, packet / "public", packet / "public",
                                    screen_rules={"cutoffUtc": cutoff.isoformat(), "maxFilingAgeDays": 125})


def common_equity(packet, manifest, row, filing, listings, price_source):
    ticker = row["ticker"]
    if ticker not in REVIEWED:
        return None
    cik, symbols = REVIEWED[ticker]
    if row["cik"] != cik or {item["ticker"] for item in listings} != symbols:
        return None
    name = f"covers/{cik}.xml.gz"
    receipt = manifest["files"].get(name, {})
    if receipt.get("accession") != filing["accession"]:
        return None
    raw = gzip.decompress((packet / "public" / name).read_bytes())
    if hashlib.sha256(raw).hexdigest() != receipt["sha256"]:
        raise ValueError("Issuer cover digest mismatch")
    doc = ET.fromstring(raw)
    contexts = {c.get("id"): c for c in doc.findall("{*}context")}
    units = {u.get("id"): u.findtext("{*}measure") for u in doc.findall("{*}unit")}
    members = {"us-gaap:CommonClassAMember": "A", "us-gaap:CommonClassBMember": "B", "goog:CapitalClassCMember": "C"}
    counts, dates = {}, set()
    for n in doc.findall("{*}EntityCommonStockSharesOutstanding"):
        c = contexts[n.get("contextRef")]
        axes = [(m.get("dimension"), m.text) for m in c.findall(".//{*}explicitMember")]
        if (len(axes) != 1 or axes[0][0] != "us-gaap:StatementClassOfStockAxis" or axes[0][1] not in members or
            c.findtext("{*}entity/{*}identifier") != cik or units.get(n.get("unitRef")) not in ("shares", "xbrli:shares")):
            return None
        k = members[axes[0][1]]
        if k in counts or not (n.text or "").isdigit() or int(n.text) <= 0:
            return None
        counts[k] = int(n.text)
        dates.add(c.findtext("{*}period/{*}instant"))
    if set(counts) != ({"A","B","C"} if ticker == "GOOGL" else {"A","B"}) or len(dates) != 1:
        return None
    share_date = dates.pop()
    if not filing["periodEnd"] <= share_date <= filing["filed"]:
        return None
    titles = {n.get("contextRef"): " ".join((n.text or "").lower().split()) for n in doc.findall("{*}Security12bTitle")}
    exchanges = {n.get("contextRef"): n.text for n in doc.findall("{*}SecurityExchangeName")}
    listed = {n.text: titles.get(n.get("contextRef"), "") for n in doc.findall("{*}TradingSymbol") if exchanges.get(n.get("contextRef")) == "NASDAQ"}
    if not listed.get(ticker, "").startswith("class a common stock"):
        return None
    cap = row.get("universeMarketCapUsdMillions")
    if not cap or cap <= 0:
        return None
    if ticker == "GOOGL":
        if not listed.get("GOOG","").startswith("class c capital stock") or any("preferred" not in listed.get(t,"") for t in ("GOOGM","GOOGN")):
            return None
        # Consolidated liquidation preference per preferred share times total units outstanding.
        def number(tag, expected_unit):
            values = {float(n.text) for n in doc.findall("{*}"+tag)
                      if contexts[n.get("contextRef")].findtext("{*}period/{*}instant") == filing["periodEnd"] and
                      contexts[n.get("contextRef")].findtext("{*}entity/{*}identifier") == cik and
                      not contexts[n.get("contextRef")].findall(".//{*}explicitMember") and
                      ((units.get(n.get("unitRef")) or "").split(":")[-1] == expected_unit if expected_unit else n.get("unitRef") in per_share)}
            return values.pop() if len(values) == 1 else 0
        per_share = {u.get("id") for u in doc.findall("{*}unit") if u.findtext("{*}divide/{*}unitNumerator/{*}measure") == "iso4217:USD" and u.findtext("{*}divide/{*}unitDenominator/{*}measure") in ("shares", "xbrli:shares")}
        preferred = number("PreferredStockSharesOutstanding","shares") * number("PreferredStockLiquidationPreference",None)
        claim_source = receipt["url"]
    else:
        # The September cover predates the October offering. Include the full underwriters' option as an upper bound.
        if filing["accession"] != "0001628280-26-066773" or not manifest["formation"] >= "2026-11-02" or manifest["files"].get("meta-preferred.htm",{}).get("sha256") != META_OFFER_HASH:
            return None
        if hashlib.sha256((packet / "public/meta-preferred.htm").read_bytes()).hexdigest() != META_OFFER_HASH:
            raise ValueError("Meta preferred offering digest mismatch")
        preferred = (250_000_000 + 37_500_000) / 20 * 1000
        claim_source = META_OFFER
    if not 0 < preferred <= cap * 1_000_000 * .05:
        return None
    # Earlier capture formats contain only the roster ticker's price.
    if ticker == "GOOGL" and "chart/GOOG.json.gz" not in manifest["files"]:
        return None
    prices = {}
    for symbol in ([ticker, "GOOG"] if ticker == "GOOGL" else [ticker]):
        chart = price_source(packet, manifest, "chart", symbol)
        px, reason = PRICE(chart, symbol, row["exchange"], manifest["formation"], filing["periodEnd"])
        if reason:
            return None
        prices[symbol] = px
    common_cap = (counts["A"] + counts["B"]) * prices[ticker] + counts.get("C",0) * prices.get("GOOG",0)
    if not .8 <= common_cap / (cap * 1_000_000) <= 1.25:
        return None
    return {**receipt, "shareCountDate": share_date, "commonSharesByClass": counts, "classClosingPricesUsd": prices,
            "commonCapitalizationUsd": common_cap, "preferredClaimUsdUpperBound": preferred, "preferredSource": claim_source}


if __name__ == "__main__":
    import sys
    capture(Path(sys.argv[1]))
