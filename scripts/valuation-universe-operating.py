"""Qualify operating-company inputs from captured public filings and quotes."""

import argparse
from collections import Counter
from datetime import date, datetime, timezone
from functools import cache
import gzip
import hashlib
import json
import math
from pathlib import Path
import runpy

ROOT = Path(__file__).resolve().parents[1]
CURRENT = runpy.run_path(str(Path(__file__).with_name("valuation-research-current-stock-screen.py")))
COVERS = runpy.run_path(str(Path(__file__).with_name("valuation-universe-covers.py")))
REVIEWED = runpy.run_path(str(Path(__file__).with_name("valuation-reviewed-issuers.py")))
ECONOMICS = CURRENT["ECONOMICS"]
FINANCE = CURRENT["EARLIER"]
POWER = CURRENT["POWER"]
RECONCILE = runpy.run_path(str(Path(__file__).with_name("valuation-reconcile-operating-income.py")))
CALCULATIONS = runpy.run_path(str(Path(__file__).with_name("valuation-operating-calculations.py")))
MODEL = ROOT / "research/valuation"
PINS = {
    "fair-value-business-economics-registration.json": "5175507a59c9dc26313fad538bda1e3aa6691d8546b4ea374c0395ac32593426",
    "fair-value-earnings-power-registration.json": "6e9716b800eb2f9fe530e7c323b5bbd416098a36cdcac1e6479d190821ab57b1",
}
ACQUIRED = runpy.run_path(str(Path(__file__).with_name("valuation-acquired-growth.py")))
PRO_FORMA = runpy.run_path(str(Path(__file__).with_name("valuation-pro-forma-growth.py")))
OUTSIDE = runpy.run_path(str(Path(__file__).with_name("valuation-noncontrolling-interest.py")))
SHARE_BASIS = runpy.run_path(str(Path(__file__).with_name("valuation-share-basis.py")))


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


def previous_inputs(path, snapshot_path):
    raw = path.read_bytes()
    if path.name.endswith(".gz"):
        raw = gzip.decompress(raw)
    digest = sha256(raw)
    snapshot = read_json(snapshot_path)
    if snapshot.get("operating", {}).get("inputSha256") != digest:
        raise ValueError("Previous normalized inputs do not match the published snapshot.")
    previous = json.loads(raw)
    if previous.get("schemaVersion") != 1 or not isinstance(previous.get("companies"), list):
        raise ValueError("Invalid previous normalized inputs.")
    if (snapshot["operating"].get("formationSession") != previous.get("formation") or
            snapshot["operating"].get("cutoffUtc") != previous.get("cutoffUtc")):
        raise ValueError("Previous inputs and published snapshot have different valuation dates.")
    rows = {row["ticker"]: row for row in previous["companies"]}
    if len(rows) != len(previous["companies"]):
        raise ValueError("Duplicate ticker in previous normalized inputs.")
    published = snapshot.get("operating", {}).get("valued")
    if not isinstance(published, list):
        raise ValueError("Invalid previous published operating valuations.")
    published_rows = {row["ticker"]: row for row in published}
    if len(published_rows) != len(published):
        raise ValueError("Duplicate ticker in previous published valuations.")
    return {"sha256": digest, "data": previous, "rows": rows, "published": published_rows}



def shares_after_splits(filing, shares, splits, ratio_change):
    """Adjust only split changes that have not already been applied to foreign ordinary shares."""
    applied = [event for event in splits if ratio_change and
               event["effective"] == ratio_change["effective"] and
               event.get("newOrdinaryPerListedShare") == ratio_change["newOrdinaryPerListedShare"]]
    remaining = [event for event in splits if event not in applied]
    if any(filing["filed"] >= event["effective"] for event in remaining):
        return None
    scale = math.prod(event["newPerOld"] for event in remaining)
    return {**shares, "current": shares["current"] * scale, "prior": shares["prior"] * scale,
            "splitScale": scale, "splitEvidence": splits}


def qualify(packets, previous=None):
    foreign_module = runpy.run_path(str(Path(__file__).with_name("valuation-foreign-operating.py")))
    for name, expected in PINS.items():
        if sha256((MODEL / name).read_bytes()) != expected:
            raise ValueError(f"The registered operating input changed: {name}.")
    business_rules = read_json(MODEL / "fair-value-business-economics-registration.json")
    terms = read_json(MODEL / "fair-value-earnings-power-registration.json")["model"]
    verified_splits = read_json(ROOT / "src/data/verified-share-splits.json")
    qualified, excluded, captures = [], [], []
    identity = set()
    formation = cutoff = None
    @cache
    def sic_route(sic):
        result, = FINANCE["route_companies"]([{"sic": sic, "businessFacts": {}}])
        return result["route"]

    for packet in packets:
        universe = read_json(packet / "universe.json")
        if universe.get("limit") is not None or universe["roster"] + len(universe["excluded"]) != universe["universe"]:
            raise ValueError("The captured roster is not the complete requested universe.")
        raw_directory = (packet / "sec-directory.json").read_bytes()
        if sha256(raw_directory) != universe["directorySha256"]:
            raise ValueError("The SEC listings directory changed.")
        directory = json.loads(raw_directory)
        by_cik = {}
        for values in directory["data"]:
            item = dict(zip(directory["fields"], values, strict=True))
            by_cik.setdefault(str(item["cik"]).zfill(10), []).append(item)
        manifest_raw = (packet / "public/capture.json").read_bytes()
        manifest = json.loads(manifest_raw)
        roster = read_json(packet / "roster.json")
        for row in roster:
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
        for row in roster:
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
            catalog = source(packet, manifest, "catalogs", cik)
            facts = source(packet, manifest, "facts", cik)
            chart = source(packet, manifest, "chart", ticker)
            if not catalog or not facts or not chart:
                excluded.append(base | {"reason": "company-source-unavailable"})
                continue
            if int(cik) != int(catalog["cik"]) or int(cik) != int(facts["cik"]):
                raise ValueError(f"The SEC issuer identity does not match {ticker}.")
            tree = facts["facts"].get("us-gaap", {})
            sic = int(catalog.get("sic") or 0)
            release = foreign_data = None
            cover = operating_source = revenue_source = None
            filing = CURRENT["filing_catalog"](catalog, cutoff_at)
            if not filing or (date.fromisoformat(formation) - date.fromisoformat(filing["periodEnd"])).days > 125:
                recent = catalog["filings"]["recent"]
                foreign = any(
                    form in {"20-F", "40-F"} and accepted
                    and datetime.fromisoformat(accepted.replace("Z", "+00:00")) <= cutoff_at
                    and (not filing or filed > filing["filed"])
                    for form, accepted, filed in zip(recent["form"], recent["acceptanceDateTime"], recent["filingDate"], strict=True)
                )
                release = REVIEWED["earnings"](packet, manifest, row, catalog, filing, cutoff_at)
                if release:
                    filing = release["filing"]
                    periods, shares, net, exposure = (release[key] for key in ("periods", "shares", "netIncome", "exposure"))
                elif not foreign:
                    excluded.append(base | {"reason": "periodic-filing-not-current"})
                    continue
                else:
                    if sic_route(sic) != "operating":
                        excluded.append(base | {"reason": "outside-operating-scope"})
                        continue
                    foreign_data, reason = foreign_module["foreign_inputs"](packet, manifest, row, catalog, facts, cutoff_at, formation)
                    if not foreign_data:
                        excluded.append(base | {"reason": reason})
                        continue
                    filing = foreign_data["filing"]
                    periods, shares, net = (foreign_data[key] for key in ("periods", "shares", "net"))
                    exposure = {}
            else:
                # Reviewed evidence comes first because it can include a claim issued after the cover was filed.
                cover = REVIEWED["common_equity"](packet, manifest, row, filing, matches, source) if len(matches) != 1 else None
                if len(matches) != 1 and cover is None:
                    cover = COVERS["verified_cover"](packet, manifest, row, filing, {item["ticker"] for item in matches})
                if len(matches) != 1 and cover is None:
                    excluded.append(base | {"reason": "multiple-listed-share-classes"})
                    continue
                if cover and cover.get("preferredSecurities"):
                    preferred = COVERS["preferred_claim_evidence"](tree, filing, row.get("universeMarketCapUsdMillions"), cover)
                    if preferred is None:
                        excluded.append(base | {"reason": "preferred-claims-unverified"})
                        continue
                    cover["preferredClaimEvidence"] = preferred
                calculation, instance, calculation_source = CALCULATIONS["verified_calculation"](packet, manifest, row, filing)
                tree, from_instance = RECONCILE["merge_missing_accession_facts"](tree, instance, cik, filing)
                periods, shares, net, exposure, operating_source = RECONCILE["filing_inputs_with_reconciled_operating_income"](
                    CURRENT, tree, filing, formation, calculation, instance, cik)
                if from_instance and periods is not None and operating_source is None:
                    operating_source = {"method": "filing-instance-us-gaap", "tags": [periods["revenueTag"], "OperatingIncomeLoss"]}
                if operating_source:
                    operating_source["filingEvidence"] = calculation_source
                if periods and not shares and instance:
                    shares = SHARE_BASIS["listed_class_shares"](instance, cik, ticker, filing, periods, tree)
                    if shares:
                        shares["filingEvidence"] = calculation_source["instance"]
                if shares and not COVERS["covers_every_class"](cover, shares["current"]):
                    shares = None
            if exposure:
                result, = FINANCE["route_companies"]([{"sic": sic, "businessFacts": exposure}])
                route = result["route"]
            else:
                route = sic_route(sic)
            reason = None
            if route != "operating":
                reason = "outside-operating-scope"
            elif not periods or not shares or net is None:
                reason = "comparable-filing-incomplete"
            elif net <= 0 or periods["current"]["operatingIncome"] <= 0:
                reason = "period-not-profitable"
            elif foreign_data is None and CALCULATIONS["competing_revenue_facts"](
                    tree, filing, periods, CURRENT["REVENUE"]):
                periods = RECONCILE["verify_competing_revenue"](periods, calculation, instance, cik, bool(operating_source))
                if periods is None:
                    reason = "consolidated-revenue-unverified"
                else:
                    revenue_source = {"tag": periods["revenueTag"], "filingEvidence": calculation_source}
            if not reason:
                report_end = periods["current"]["end"]
                splits = [event for event in verified_splits if event["ticker"] == ticker and event["issuerId"] == cik
                          and report_end < event["effective"] <= formation]
                price, reason = SHARE_BASIS["price_mark"](chart, ticker, row["exchange"], formation, report_end, splits)
                price_source = None
                if (reason == "same-session-price-unavailable" and previous and
                        previous["data"].get("formation") == formation and previous["data"].get("cutoffUtc") == cutoff):
                    prior = previous["rows"].get(ticker)
                    published = previous["published"].get(ticker)
                    prior_price = SHARE_BASIS["previous_quote"](
                        prior, ticker, cik, row["securityId"], filing, report_end, splits)
                    if (prior_price is not None and published and published.get("status") == "valued" and
                            (published.get("issuerId"), published.get("securityId"), published.get("filingAccession"),
                             published.get("filingAcceptedAt"), published.get("filingPeriodEnd"),
                             published.get("formationPriceUsdPerShare")) ==
                            (cik, row["securityId"], filing["accession"], filing["acceptedAt"],
                             filing["periodEnd"], prior_price)):
                        price, reason = SHARE_BASIS["price_mark"](
                            chart, ticker, row["exchange"], formation, report_end, splits, prior_price)
                        if not reason:
                            price_source = {"previousInputSha256": previous["sha256"],
                                            "formation": formation, "cutoffUtc": cutoff,
                                            "captures": previous["data"].get("captures", []),
                                            **({"original": prior["priceSource"].get("original", prior["priceSource"])}
                                               if prior.get("priceSource") else {})}
                if splits and not reason:
                    ratio_change = foreign_data and foreign_data["evidence"].get("shareRatioChange")
                    adjusted = shares_after_splits(filing, shares, splits, ratio_change)
                    if adjusted is None:
                        reason = "filed-share-basis-needs-reconciliation"
                    else:
                        shares = adjusted
                # The public company index supplies an independent capitalization
                # check for share units and share-class mismatches in SEC facts.
                market_cap = row.get("universeMarketCapUsdMillions")
                if foreign_data and not (isinstance(market_cap, (int, float)) and market_cap > 0):
                    reason = reason or "filed-share-count-capitalization-conflict"
                if not reason and isinstance(market_cap, (int, float)) and market_cap > 0:
                    ratio = price * shares["current"] / (market_cap * 1_000_000)
                    if foreign_data and not 0.8 <= ratio <= 1.25:
                        cap_evidence = foreign_module["BASIS"]["reconcile_adr_capitalization"](
                            packet, manifest, row, catalog, foreign_data["evidence"]["shareCover"],
                            shares["current"], price, formation)
                        if cap_evidence:
                            foreign_data["evidence"]["capitalizationCheck"] = cap_evidence
                        else:
                            reason = "filed-share-count-capitalization-conflict"
                    elif not 0.5 <= ratio <= 2:
                        evidence = SHARE_BASIS["share_unit_evidence"](tree, filing, periods, shares)
                        if evidence and 0.8 <= ratio * evidence["scale"] <= 1.25:
                            shares = {**shares, "current": shares["current"] * evidence["scale"],
                                      "prior": shares["prior"] * evidence["scale"], "unitEvidence": evidence}
                        else:
                            reason = "filed-share-count-capitalization-conflict"
            if reason:
                excluded.append(base | {"reason": reason})
                continue
            outside = None
            if not release and not foreign_data:
                periods, shares, outside = OUTSIDE["parent_basis"](tree, periods, shares, filing)
            signals = POWER["signals"](periods, terms)
            if release:
                health = {"status": "provisional-earnings-release", "pass": False}
            elif foreign_data and (foreign_data["evidence"]["reportingCurrency"] != "USD" or not tree):
                # Foreign income is normalized to USD. The separate historical health screen needs
                # verified balance sheets and three annual periods on that same basis.
                health = {"status": "incomplete-operating-history", "pass": False}
            else:
                annual = ECONOMICS["annual_history"](tree, formation, business_rules["researchLifeYears"] + 3, verified_debt=True)
                economics = ECONOMICS["operating_economics"](annual, business_rules)
                latest_balance = ECONOMICS["verified_balance"](tree, {**filing, "end": filing["periodEnd"]})
                economics = ({**economics, "netDebt": latest_balance["netDebt"], "latestBalance": latest_balance}
                             if economics is not None and latest_balance is not None else None)
                health = CURRENT["balance_sheet_health"](
                    {"annualRecords": annual, "operatingEconomics": economics, "filing": filing}, tree, business_rules)
            acquisition = None if release or foreign_data else ACQUIRED["acquired_growth"](tree, periods, filing["filed"])
            if acquisition:
                growth = PRO_FORMA["captured_growth"](packet, manifest, cik, catalog, cutoff_at, periods, filing,
                                                      previous["rows"].get(ticker) if previous else None)
                if growth:
                    acquisition["proForma"] = growth
            qualified.append(base | {"filing": filing, "priceUsdPerShare": price,
                "capitalizationUsd": (cover or {}).get("commonCapitalizationUsd", price * shares["current"]), "comparablePeriods": periods,
                "dilutedShareEvidence": shares, "netIncomeUsd": net, "signals": signals, "health": health,
                **({"priceSource": price_source} if price_source else {}),
                **({"noncontrollingInterest": outside} if outside else {}),
                **({"materialAcquisition": acquisition} if acquisition else {}),
                **({"shareClassEvidence": cover} if cover else {}),
                **({"foreignFilingEvidence": foreign_data["evidence"]} if foreign_data else {}),
                **({"operatingIncomeSource": operating_source} if operating_source else {}),
                **({"consolidatedRevenueSource": revenue_source} if revenue_source else {}),
                "forecastPeerContext": "includingProvisional" if release else "periodic", "secSic": sic})
    if formation is None:
        raise ValueError("At least one completed public capture is required.")
    return {"schemaVersion": 1, "formation": formation, "cutoffUtc": cutoff, "captures": captures,
            "screened": len(identity), "peerContexts": {context: {"securities": [r["securityId"] for r in qualified if context == "includingProvisional" or r["forecastPeerContext"] == context]} for context in sorted({r["forecastPeerContext"] for r in qualified})},
            "companies": qualified, "excluded": excluded, "exclusions": dict(Counter(item["reason"] for item in excluded))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("packets", nargs="+", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--previous-inputs", type=Path)
    parser.add_argument("--previous-snapshot", type=Path)
    args = parser.parse_args()
    if bool(args.previous_inputs) != bool(args.previous_snapshot):
        parser.error("--previous-inputs and --previous-snapshot must be supplied together")
    previous = previous_inputs(args.previous_inputs, args.previous_snapshot) if args.previous_inputs else None
    result = qualify(args.packets, previous)
    args.output.write_text(json.dumps(result, sort_keys=True) + "\n")
    print(json.dumps({"formation": result["formation"], "screened": result["screened"],
                      "qualifiedPeers": len(result["companies"]), "exclusions": result["exclusions"]}, sort_keys=True))
