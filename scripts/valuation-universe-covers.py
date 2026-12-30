"""Capture and verify SEC cover pages for issuers with multiple listed securities."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import gzip
import hashlib
import json
from pathlib import Path
import re
import runpy
from urllib.error import HTTPError
from xml.etree import ElementTree
from xml.etree.ElementTree import ParseError

SCRIPTS = Path(__file__).resolve().parent
SHARE_COVER = runpy.run_path(str(SCRIPTS / "valuation_research_share_cover.py"))
verify_share_cover = SHARE_COVER["verify_share_cover"]
PUBLIC = runpy.run_path(str(SCRIPTS / "valuation-research-company-public-packet.py"))
CURRENT = runpy.run_path(str(SCRIPTS / "valuation-research-current-stock-screen.py"))


def capture_covers(packet):
    packet = Path(packet)
    public = packet / "public"
    universe = json.loads((packet / "universe.json").read_text())
    cutoff = datetime.fromisoformat(universe["cutoffUtc"])
    manifest_file = public / "capture.json"
    manifest = json.loads(manifest_file.read_text())
    roster = json.loads((packet / "roster.json").read_text())
    sources = PUBLIC["PublicSources"]()
    (public / "covers").mkdir(exist_ok=True)

    def capture(row):
        cik = row["cik"]
        name = f"covers/{cik}.xml.gz"
        entry = manifest["files"].get(f"catalogs/{cik}.json.gz")
        if not entry or "sha256" not in entry:
            return name, {"unavailable": "catalog-unavailable"}
        catalog_bytes = gzip.decompress((public / "catalogs" / f"{cik}.json.gz").read_bytes())
        if hashlib.sha256(catalog_bytes).hexdigest() != entry["sha256"]:
            raise ValueError(f"The catalog for {cik} changed.")
        filing = CURRENT["filing_catalog"](json.loads(catalog_bytes), cutoff)
        if not filing:
            return name, {"unavailable": "filing-unavailable"}
        document = filing["document"]
        if not re.fullmatch(r"[A-Za-z0-9_.-]+\.html?", document) or not re.fullmatch(r"\d{10}-\d{2}-\d{6}", filing["accession"]):
            return name, {"unavailable": "unsupported-filing-name"}
        filename = re.sub(r"\.html?$", "_htm.xml", document, flags=re.IGNORECASE)
        url = f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{filing['accession'].replace('-', '')}/{filename}"
        try:
            raw = sources.get_bytes(url, True, accept="application/xml")
        except HTTPError as error:
            if error.code not in (404, 410):
                raise
            return name, {"url": url, "unavailable": f"http-{error.code}"}
        (public / name).write_bytes(gzip.compress(raw, mtime=0))
        return name, {"url": url, "sha256": hashlib.sha256(raw).hexdigest(), "accession": filing["accession"]}

    candidates = [row for row in roster if row.get("listedClassCount", 1) > 1]
    with ThreadPoolExecutor(max_workers=4) as pool:
        for name, receipt in pool.map(capture, candidates):
            manifest["files"][name] = receipt
    manifest_file.write_text(json.dumps(manifest, indent=2) + "\n")
    return len(candidates)


def verified_cover(packet, manifest, row, filing, listed=()):
    name = f"covers/{row['cik']}.xml.gz"
    entry = manifest["files"].get(name)
    if not entry or entry.get("unavailable") or entry.get("accession") != filing["accession"]:
        return None
    raw = gzip.decompress((Path(packet) / "public" / name).read_bytes())
    if hashlib.sha256(raw).hexdigest() != entry.get("sha256"):
        raise ValueError(f"The SEC cover for {row['ticker']} changed.")
    exchange = "NASDAQ" if row["exchange"] == "Nasdaq" else row["exchange"]
    try:
        doc = ElementTree.fromstring(raw)
        status, _, _, _, _ = verify_share_cover(
            doc, row["cik"], filing["periodEnd"], filing["acceptedAt"], row["ticker"], exchange,
            exact_date=True, allow_ancillary_debt=True, require_direct_shares=True, allow_preferred=True,
            allow_unlisted_classes=True,
        )
    except ParseError:
        return None
    if status != "verified-single-class-cover":
        return None
    titles = [(node.text or "").strip() for node in doc.findall("{*}Security12bTitle")]
    preferred = [title for title in titles if re.search(r"\bpreferred\s+(?:stock|shares?)\b", title, re.I)]
    receipt = {"url": entry["url"], "sha256": entry["sha256"], "accession": filing["accession"]}
    classes = SHARE_COVER["shares_by_common_class"](doc, row["cik"], filing["periodEnd"], filing["acceptedAt"])
    if classes:
        # A security listed after the cover was filed could be a claim the cover does not show.
        named = {normalized_symbol(node.text) for node in doc.findall("{*}TradingSymbol")}
        if not {normalized_symbol(symbol) for symbol in listed} <= named:
            return None
        receipt["commonClasses"] = classes
    if preferred:
        receipt["preferredSecurities"] = preferred
        contexts = {node.get("id"): node for node in doc.findall("{*}context")}
        units = {node.get("id"): node for node in doc.findall("{*}unit")}
        def instant_values(tag, expected_unit):
            values = set()
            for node in doc.findall("{*}" + tag):
                context = contexts.get(node.get("contextRef"))
                if context is None or context.findtext("{*}entity/{*}identifier") != row["cik"] or (
                    context.findtext("{*}period/{*}instant") != filing["periodEnd"]) or not node.text:
                    continue
                unit = units.get(node.get("unitRef"))
                if unit is None:
                    continue
                direct = unit.findtext("{*}measure")
                numerator = unit.findtext("{*}divide/{*}unitNumerator/{*}measure")
                denominator = unit.findtext("{*}divide/{*}unitDenominator/{*}measure")
                unit_name = (direct or "").split(":")[-1]
                usd_per_share = ((numerator or "").split(":")[-1] == "USD" and
                                 (denominator or "").split(":")[-1] == "shares")
                if (expected_unit == "shares" and unit_name != "shares") or (
                    expected_unit == "USD/shares" and not usd_per_share):
                    continue
                try:
                    amount = float(node.text)
                except ValueError:
                    continue
                if amount > 0:
                    values.add(amount)
            return values
        shares = instant_values("PreferredStockSharesOutstanding", "shares")
        par = instant_values("PreferredStockParOrStatedValuePerShare", "USD/shares")
        if len(preferred) == len(shares) == len(par) == 1:
            receipt["preferredParValueUsd"] = next(iter(shares)) * next(iter(par))
    return receipt


def normalized_symbol(value):
    """Match the SEC directory's series spelling (F-PB) with the exchange's (FPRB)."""
    return re.sub(r"PR([A-Z])$", r"P\1", re.sub(r"[^A-Z0-9]", "", (value or "").upper()))


def covers_every_class(cover, diluted):
    """Require the filed diluted count to include every common class, listed or not."""
    classes = (cover or {}).get("commonClasses")
    return not classes or 0.95 <= diluted / sum(classes["shares"].values()) <= 1.25


def preferred_claim_evidence(tree, filing, market_cap_millions, cover):
    """Only accept a small, directly reported non-par preferred claim."""
    if not isinstance(market_cap_millions, (int, float)) or market_cap_millions <= 0 or (
        len(cover.get("preferredSecurities", [])) != 1):
        return None

    def value(tag, unit="USD"):
        facts = tree.get(tag, {}).get("units", {}).get(unit, [])
        values = {fact["val"] for fact in facts if fact.get("accn") == filing["accession"]
                  and fact.get("end") == filing["periodEnd"] and not fact.get("start")}
        return next(iter(values)) if len(values) == 1 else None

    claims = []
    for tag in ("PreferredStockLiquidationPreferenceValue", "PreferredStockRedemptionValue",
                "PreferredStockCarryingValue", "PreferredStockValue"):
        claim = value(tag)
        if not isinstance(claim, (int, float)) or claim <= 0:
            continue
        # Par value is not a meaningful measure of the preferred claim.
        if tag == "PreferredStockValue":
            par_value = cover.get("preferredParValueUsd")
            if par_value is None or abs(claim - par_value) <= max(1, claim * 0.001):
                continue
        claims.append((claim, tag))
    if not claims:
        return None
    claim, tag = max(claims)
    if claim > market_cap_millions * 1_000_000 * 0.05:
        return None
    return {"tag": tag, "amountUsd": claim, "accession": filing["accession"],
            "periodEnd": filing["periodEnd"], "commonMarketCapUsd": market_cap_millions * 1_000_000,
            "maximumCommonCapFraction": 0.05}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packet", type=Path)
    args = parser.parse_args()
    print(f"Captured cover evidence for {capture_covers(args.packet)} issuers.")
