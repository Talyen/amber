"""Qualify operating-company inputs from captured public filings and quotes."""

import argparse
from collections import Counter
from datetime import date, datetime, timezone
from decimal import Decimal
import gzip
import hashlib
import json
import math
from pathlib import Path
import runpy
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
CURRENT = runpy.run_path(str(Path(__file__).with_name("valuation-research-current-stock-screen.py")))
ECONOMICS = CURRENT["ECONOMICS"]
FINANCE = CURRENT["EARLIER"]
POWER = CURRENT["POWER"]
MODEL = ROOT / "research/valuation"
PINS = {
    "fair-value-business-economics-registration.json": "5175507a59c9dc26313fad538bda1e3aa6691d8546b4ea374c0395ac32593426",
    "fair-value-earnings-power-registration.json": "6e9716b800eb2f9fe530e7c323b5bbd416098a36cdcac1e6479d190821ab57b1",
}
ZONE = ZoneInfo("America/New_York")


def read_json(path):
    return json.loads(path.read_bytes())


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def source(packet, manifest, kind, identity):
    name = f"{kind}/{identity}.json.gz"
    entry = manifest["files"].get(name)
    if not entry:
        raise ValueError(f"Missing capture entry {name}.")
    if entry.get("unavailable"):
        raise ValueError(f"The public source capture is incomplete: {name} ({entry['unavailable']}).")
    raw = gzip.decompress((packet / "public" / name).read_bytes())
    if sha256(raw) != entry.get("sha256"):
        raise ValueError(f"Captured source changed: {name}.")
    return json.loads(raw)


def price_mark(document, ticker, exchange, day, report_end):
    if not document or not document.get("chart", {}).get("result"):
        return None, "matching-daily-price-unavailable"
    chart, = document["chart"]["result"]
    meta = chart["meta"]
    if (meta.get("symbol") != ticker or meta.get("currency") != "USD" or meta.get("instrumentType") != "EQUITY"
            or meta.get("exchangeTimezoneName") != "America/New_York"
            or meta.get("exchangeName") not in ({"NMS", "NGM", "NCM"} if exchange == "Nasdaq" else {"NYQ"})):
        return None, "daily-price-or-exchange-identity-conflict"
    def session(value):
        return datetime.fromtimestamp(value, ZONE).date().isoformat()
    quote = chart["indicators"]["quote"][0]
    closes = quote["close"]
    volumes = quote.get("volume", [])
    marks = {}
    for i, timestamp in enumerate(chart.get("timestamp", [])):
        if i < len(closes):
            marks[session(timestamp)] = (closes[i], volumes[i] if i < len(volumes) else None)
    value, volume = marks.get(day, (None, None))
    if not isinstance(value, (float, int)) or not math.isfinite(value) or value <= 0 or not isinstance(volume, (float, int)) or volume <= 0:
        return None, "same-session-price-unavailable"
    if not marks or min(marks) > report_end or any(
        report_end < session(item["date"]) <= day
        for item in chart.get("events", {}).get("splits", {}).values()
    ):
        return None, "filed-share-basis-needs-reconciliation"
    return float(Decimal(str(value)).quantize(Decimal("0.01"))), None


def qualify(packets):
    for name, expected in PINS.items():
        if sha256((MODEL / name).read_bytes()) != expected:
            raise ValueError(f"The registered operating input changed: {name}.")
    business_rules = read_json(MODEL / "fair-value-business-economics-registration.json")
    terms = read_json(MODEL / "fair-value-earnings-power-registration.json")["model"]
    qualified, excluded, captures = [], [], []
    identity = set()
    formation = cutoff = None
    for packet in packets:
        universe = read_json(packet / "universe.json")
        if universe.get("limit") is not None or universe["roster"] + len(universe["excluded"]) != universe["universe"]:
            raise ValueError("The captured roster is not the complete requested universe.")
        raw_directory = (packet / "sec-directory.json").read_bytes()
        if sha256(raw_directory) != universe["directorySha256"]:
            raise ValueError("The SEC listings directory changed.")
        directory = json.loads(raw_directory)
        listings = [dict(zip(directory["fields"], row, strict=True)) for row in directory["data"]]
        by_cik = {}
        for item in listings:
            by_cik.setdefault(str(item["cik"]).zfill(10), []).append(item)
        manifest_raw = (packet / "public/capture.json").read_bytes()
        manifest = json.loads(manifest_raw)
        for row in read_json(packet / "roster.json"):
            for kind, identifier in (("catalogs", row["cik"]), ("facts", row["cik"]), ("chart", row["ticker"])):
                name = f"{kind}/{identifier}.json.gz"
                entry = manifest["files"].get(name)
                if not entry or entry.get("unavailable") or not (packet / "public" / name).is_file():
                    raise ValueError(f"The source capture is incomplete: {name}.")
        if (manifest["formation"], manifest["cutoffUtc"]) != (universe["formation"], universe["cutoffUtc"]):
            raise ValueError("The source capture and listing universe have different sessions.")
        if formation is None:
            formation, cutoff = universe["formation"], universe["cutoffUtc"]
        if (formation, cutoff) != (universe["formation"], universe["cutoffUtc"]):
            raise ValueError("All public captures must use the same completed session.")
        cutoff_at = datetime.fromisoformat(cutoff)
        if cutoff_at.tzinfo is None or cutoff_at > datetime.now(timezone.utc):
            raise ValueError("The capture cutoff must identify a completed session.")
        captures.append({"manifestSha256": sha256(manifest_raw), "directorySha256": universe["directorySha256"],
                         "companiesSha256": universe["companiesSha256"], "liveIndexSha256": universe.get("liveIndexSha256")})
        for item in universe["excluded"]:
            key = (item["ticker"], item["cik"])
            if key in identity:
                raise ValueError("A security appears in multiple captures.")
            identity.add(key)
            excluded.append(item)
        for row in read_json(packet / "roster.json"):
            ticker, cik = row["ticker"], row["cik"]
            key = (ticker, cik)
            if key in identity:
                raise ValueError("A security appears in multiple captures.")
            identity.add(key)
            matches = by_cik.get(cik, [])
            exact = [item for item in matches if item["ticker"].upper().replace(".", "-") == ticker]
            if len(exact) != 1 or exact[0]["exchange"] != row["exchange"]:
                raise ValueError(f"The saved SEC listing does not match {ticker}.")
            base = {"ticker": ticker, "issuerId": cik, "name": row["name"], "securityId": row["securityId"],
                    "universeMarketCapUsdMillions": row["universeMarketCapUsdMillions"]}
            if len(matches) != 1:
                excluded.append(base | {"reason": "multiple-listed-share-classes"})
                continue
            catalog = source(packet, manifest, "catalogs", cik)
            facts = source(packet, manifest, "facts", cik)
            chart = source(packet, manifest, "chart", ticker)
            if not catalog or not facts or not chart:
                excluded.append(base | {"reason": "company-source-unavailable"})
                continue
            if int(cik) != int(catalog["cik"]) or int(cik) != int(facts["cik"]):
                raise ValueError(f"The SEC issuer identity does not match {ticker}.")
            filing = CURRENT["filing_catalog"](catalog, cutoff_at)
            if not filing or (date.fromisoformat(formation) - date.fromisoformat(filing["periodEnd"])).days > 125:
                excluded.append(base | {"reason": "periodic-filing-not-current"})
                continue
            tree = facts["facts"].get("us-gaap", {})
            periods, shares, net, exposure = CURRENT["filing_inputs"](tree, filing, formation)
            sic = int(catalog.get("sic") or 0)
            route, = FINANCE["route_companies"]([{"sic": sic, "businessFacts": exposure}])
            reason = None
            if route["route"] != "operating":
                reason = "outside-operating-scope"
            elif not periods or not shares or net is None:
                reason = "comparable-filing-incomplete"
            elif net <= 0 or periods["current"]["operatingIncome"] <= 0:
                reason = "period-not-profitable"
            else:
                price, reason = price_mark(chart, ticker, row["exchange"], formation, periods["current"]["end"])
                # The public company index supplies an independent capitalization
                # check for share units and share-class mismatches in SEC facts.
                market_cap = row.get("universeMarketCapUsdMillions")
                if not reason and isinstance(market_cap, (int, float)) and market_cap > 0:
                    ratio = price * shares["current"] / (market_cap * 1_000_000)
                    if not 0.5 <= ratio <= 2:
                        reason = "filed-share-count-capitalization-conflict"
            if reason:
                excluded.append(base | {"reason": reason})
                continue
            signals = POWER["signals"](periods, terms)
            annual = ECONOMICS["annual_history"](tree, formation, business_rules["researchLifeYears"] + 3, verified_debt=True)
            economics = ECONOMICS["operating_economics"](annual, business_rules)
            latest_balance = ECONOMICS["verified_balance"](tree, {**filing, "end": filing["periodEnd"]})
            economics = ({**economics, "netDebt": latest_balance["netDebt"], "latestBalance": latest_balance}
                         if economics is not None and latest_balance is not None else None)
            health = CURRENT["balance_sheet_health"](
                {"annualRecords": annual, "operatingEconomics": economics, "filing": filing}, tree, business_rules)
            qualified.append(base | {"filing": filing, "priceUsdPerShare": price,
                "capitalizationUsd": price * shares["current"], "comparablePeriods": periods,
                "dilutedShareEvidence": shares, "netIncomeUsd": net, "signals": signals, "health": health,
                "forecastPeerContext": "periodic", "secSic": sic})
    if formation is None:
        raise ValueError("At least one completed public capture is required.")
    return {"schemaVersion": 1, "formation": formation, "cutoffUtc": cutoff, "captures": captures,
            "screened": len(identity), "peerContexts": {"periodic": {"securities": [row["securityId"] for row in qualified]}},
            "companies": qualified, "excluded": excluded, "exclusions": dict(Counter(item["reason"] for item in excluded))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packets", nargs="+", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = qualify(args.packets)
    args.output.write_text(json.dumps(result, sort_keys=True) + "\n")
    print(json.dumps({"formation": result["formation"], "screened": result["screened"],
                      "qualifiedPeers": len(result["companies"]), "exclusions": result["exclusions"]}, sort_keys=True))
