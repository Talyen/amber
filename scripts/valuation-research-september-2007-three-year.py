"""Compare frozen operating forecasts over the 2007–2010 crisis and recovery."""

import argparse
from collections import Counter
from decimal import Decimal
import gzip
import json
from pathlib import Path
import re
import runpy

HERE = Path(__file__).resolve().parent
RESEARCH = HERE.parent / "research" / "valuation"
REGISTRATION = RESEARCH / "fair-value-september-2007-three-year-registration.json"
FREEZE = RESEARCH / "fair-value-september-2007-three-year-freeze.json"
MARKET = RESEARCH / "fair-value-september-2007-three-year-market.json"
RECEIPT = RESEARCH / "fair-value-september-2007-three-year-receipt.json"
STUDY = runpy.run_path(str(HERE / "valuation-research-september-2005.py"))
FORMATION_FUNDS = runpy.run_path(str(HERE / "valuation-research-september-2002-five-year.py"))
PRECEDENT = runpy.run_path(str(HERE / "valuation-research-september-2005-three-year.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
READ, HASH = STUDY["READ"], STUDY["HASH"]
CHECKED = PRECEDENT["CHECKED"]
SCORER, ENGINE = PRECEDENT["SCORER"], PRECEDENT["ENGINE"]


def position_key(name):
    cleaned = re.sub(r"\s*\([a-z0-9,]+\)$", "", name.rstrip("* "), flags=re.I)
    return STUDY["contemporaneous_key"](cleaned)


def june_positions(path):
    text = path.read_text(encoding="latin-1")
    heading = re.search(
        r"S&P 500 INDEX FUND\s+Schedule of Investments\s+June 30, 2007 \(unaudited\)",
        text,
    )
    if not heading:
        raise ValueError("The dated GEI S&P 500 fund schedule was not found.")
    section = text[heading.end():].split("TOTAL INVESTMENTS IN SECURITIES", 1)[0]
    if "COMMON STOCK -- 98.0%" not in section:
        raise ValueError("The common-stock section was not found.")
    output = []
    previous = ""
    for line in section.splitlines():
        matched = re.fullmatch(r"\s*(.*?)\s+([\d,]+)\s+\$?\s*([\d,]+)(?:\([a-z, ]+\))*\s*", line)
        if matched:
            name, shares, value = matched.groups()
            if not name and previous:
                name = previous
            elif re.match(r"^\s{2,}\S", line) and previous and not re.search(r"\d", previous):
                name = previous + " " + name
            name = " ".join(name.split())
            if name and re.search(r"[A-Za-z]", name):
                output.append((name, int(shares.replace(",", "")), int(value.replace(",", ""))))
        previous = line.strip()
    # The Financials subtotal includes a malformed $441,592 Host Hotels line.
    # Its rank is outside the selected positions under either reading.
    if len(output) != 500:
        raise ValueError(f"Unexpected GEI common-stock row count: {len(output)}.")
    return output


def freeze(directory, fund_dir, roster_pins):
    rules = READ(REGISTRATION)
    start = rules["formation"]
    for name, pin in rules["formationFiles"].items():
        CHECKED(directory / name, pin["sha256"])
    for name, pin in (rules["modelFiles"] | rules["formationFundRegistrations"]).items():
        CHECKED(RESEARCH / name, pin)
    roster = READ(roster_pins)
    ranked = sorted(june_positions(directory / "ge-june-2007.txt"),
                    key=lambda position: (-position[2], position[0]))[:rules["rosterSize"]]
    prior_rules = READ(FORMATION_FUNDS["REGISTER"])
    spy, vanguard = FORMATION_FUNDS["exit_marks"](fund_dir, prior_rules)
    positions = FORMATION_FUNDS["CRISIS"]["plain_spy"](fund_dir / "spy-2007.txt", 2007)
    earlier_filings = STUDY["filings"](directory, start, rules["filingIndexes"])
    settings = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    by_key = {}
    for cik, (_, name, _, _) in earlier_filings.items():
        by_key.setdefault(STUDY["contemporaneous_key"](name), []).append(cik)
    candidates, excluded = [], []
    for (name, shares, value), intake in zip(ranked, roster, strict=True):
        assert (name, shares, value) == tuple(intake[k] for k in ("name", "shares", "value"))
        chosen = intake["filing"]
        september = tuple(intake.get(k) for k in ("septemberSpyName", "septemberSpyShares", "septemberSpyValue"))
        finding = {"name": name, "juneFundWeight": value}
        if september[0] is None:
            assert chosen is None
            excluded.append(finding | {"reason": "formation-fund-class-unconfirmed"})
            continue
        assert september in positions
        key = position_key(september[0])
        original_key = position_key(name)
        assert rules.get("formationPositionAliases", {}).get(original_key, original_key) == key, (name, september[0])
        mark = spy.get(key)
        vanguard_key = rules.get("vanguardPositionAliases", {}).get(key, key)
        if mark is None or mark != vanguard.get(vanguard_key):
            assert chosen is None
            excluded.append(finding | {"reason": "two-fund-share-mark-unconfirmed"})
            continue
        assert mark == Decimal(str(intake["septemberPrice"]))
        finding |= {"name": september[0], "weight": september[2], "formationClose": float(mark)}
        if chosen is None or "sha256" not in chosen:
            excluded.append(finding | {"reason": intake.get("reason", "original-filing-unavailable")})
            continue
        filing_key = rules["filingIdentityAliases"].get(original_key, key)
        assert by_key[filing_key] == [chosen["cik"]], (name, chosen["cik"])
        candidate, exclusion = STUDY["prepare_company"](directory, rules, september[0], key, mark, finding,
                                                        chosen, earlier_filings, settings)
        if exclusion:
            excluded.append(exclusion)
        else:
            candidates.append(candidate)
    assert len({row["issuerId"] for row in candidates}) == len(candidates)
    included, peer_count = STUDY["prepare_forecasts"](start, candidates, excluded)
    assert len(included) + len(excluded) == len(roster)
    return {"formation": start, "terminal": rules["terminal"], "registrationSha256": HASH(REGISTRATION.read_bytes()),
            "rosterSha256": HASH(roster_pins.read_bytes()), "rosterSize": len(roster), "peerCount": peer_count,
            "included": included, "excluded": excluded}


def existing_price(row, start, end, market_dir, market, funds, tolerance):
    issuer = row["issuerId"]
    ticker = market["symbols"][issuer]
    action_issue = PRECEDENT["unresolved_actions"](row, ticker, start, end, market_dir, market)
    if action_issue:
        return None, action_issue, {}
    name = ticker + ".json"
    if name not in market["sources"]:
        return None, "original-daily-share-series-unavailable", {}
    return corroborated_price(row, ticker, start, end, market_dir / name, funds, tolerance)


def corroborated_price(row, ticker, start, end, path, funds, tolerance):
    key = position_key(row["name"])
    first, second = (marks.get(key) for marks in funds)
    if first is None or first != second:
        return None, "two-terminal-fund-marks-unconfirmed", {}
    result, = READ(path)["chart"]["result"]
    assert (result["meta"]["symbol"], result["meta"]["currency"]) == (ticker, "USD")
    return SCORER["FIVE"]["marked_price"](path, start, end, row["price"], float(first), {}, tolerance)


def checked_inputs(market_dir, manifest, forecast_digest, start, end):
    assert (manifest["forecastSha256"], manifest["formation"], manifest["terminal"]) == (forecast_digest, start, end)
    for name, pin in manifest["sources"].items():
        assert Path(name).name == name
        CHECKED(market_dir / name, pin["sha256"])
    expected = {f"{year}q{quarter}.idx.gz" for year in range(int(start[:4]), int(end[:4]) + 1)
                for quarter in range(1, 5) if (2007, 3) <= (year, quarter) <= (2010, 3)}
    assert set(manifest["filingIndexes"]) == expected
    removals = set()
    tracked = manifest["issuers"].keys()
    for name in manifest["filingIndexes"]:
        assert name in manifest["sources"]
        with gzip.open(market_dir / name, "rt", encoding="latin-1") as index:
            for line in index:
                fields = line.split("|")
                if len(fields) != 5:
                    continue
                issuer, _, form, filed, _ = fields
                cik = issuer.zfill(10)
                if cik in tracked and start < filed <= end and (form.startswith("25") or form.startswith("15-")
                                                                or form.startswith("15F-")):
                    removals.add(cik)
    return removals


def additional_price(row, ticker, start, end, market_dir, manifest, funds, tolerance, removals):
    issuer = row["issuerId"]
    if issuer in removals:
        return None, "unreviewed-removal-or-deregistration-form", {}
    case = manifest["issuers"][issuer]
    assert case["reviews"], ticker
    assert not re.search(r"\bclass\s+[A-Z]\b", row["name"], flags=re.I), row["name"]
    for review in case["reviews"]:
        name = review["file"]
        assert name in manifest["sources"]
        SCORER["INTERIM"]["verify_notice"](market_dir / name, *review["terms"])
    assert f"{ticker}.json" in manifest["sources"]
    return corroborated_price(row, ticker, start, end, market_dir / f"{ticker}.json", funds, tolerance)


def summarize(rows, prices, ratio, rules):
    selection = rules["selection"]
    compared = PRECEDENT["compare"](rows, prices, ratio, rules, annual_price_hurdle=selection["annualPriceHurdle"])
    horizon = rules["horizon"]
    methods = rules["comparisonMethods"]
    cases = [row | {"ticker": row.get("ticker") or row["name"], "forecasts": row["forecasts"][str(horizon)],
                    "indexRatio": ratio, "observed": prices[row["securityId"]]} for row in rows]
    paired = [row for row in cases if row["observed"] is not None]
    largest = max(paired, key=lambda row: (row["weight"], row["securityId"]), default=None)
    remaining = [row for row in paired if row is not largest]
    compare_rank = READ(RESEARCH / "fair-value-shortlist-ranking-registration.json")
    rankings = RANKING["compare"]({rules["formation"]: cases}, methods, horizon, selection["annualPriceHurdle"],
                                  selection["minimumDiscount"], compare_rank)
    return compared | {"largestMatchedIssuer": largest["ticker"] if largest else None, "sameSize": rankings,
                       "withoutLargest": ENGINE["pool"]([ENGINE["losses"](remaining, methods)], methods) if remaining else {}}


def score(forecast_path, market_dir, supplemental_dir, ledger, archived):
    rules = READ(REGISTRATION)
    registration = HASH(REGISTRATION.read_bytes())
    start, end = rules["formation"], rules["terminal"]
    approval = READ(FREEZE)
    assert approval["registrationSha256"] == registration
    checked = json.loads(CHECKED(forecast_path, approval["forecastSha256"]))
    assert (checked["registrationSha256"], checked["formation"], checked["terminal"]) == (registration, start, end)
    if archived:
        receipt = READ(RECEIPT)
        assert receipt["freezeSha256"] == HASH(FREEZE.read_bytes())
        assert receipt["marketRegistrationSha256"] == HASH(MARKET.read_bytes())
    else:
        SCORER["check_custody"](ledger, start, end)

    market = json.loads(CHECKED(RESEARCH / "fair-value-september-2005-market.json",
                                rules["terminalBaseMarketRegistrationSha256"]))
    supplement = READ(MARKET)
    removals = checked_inputs(supplemental_dir, supplement, approval["forecastSha256"], start, end)
    for name, spec in market["sources"].items():
        assert Path(name).name == name
        CHECKED(market_dir / name, spec["sha256"])
    funds = [STUDY["terminal_positions"]((market_dir / name).read_bytes(), spec["tables"], spec["valueScale"], spec["heading"])
             for name, spec in market["funds"].items()]
    assert len(funds) == 2
    index, _, _ = SCORER["FIVE"]["chart_splits"](market_dir / "^GSPC.json")
    assert min(index[start], index[end]) > 0
    ratio = index[end] / index[start]

    rows, actual, cases = [], {}, []
    for row in checked["included"]:
        issuer, sid = row["issuerId"], row["securityId"]
        ticker = market["symbols"].get(issuer)
        addition = supplement["issuers"].get(issuer)
        if ticker is not None:
            price, status, proof = existing_price(row, start, end, market_dir, market, funds,
                                                  rules["maximumFormationPriceDisagreementUsd"])
        elif addition:
            ticker = addition["ticker"]
            price, status, proof = additional_price(row, ticker, start, end, supplemental_dir, supplement, funds,
                                                    rules["maximumFormationPriceDisagreementUsd"], removals)
        else:
            price, status, proof = None, "original-class-continuity-evidence-unavailable", {}
        cap = row["price"] * row["shareEvidence"]["current"]
        assert cap > 0
        rows.append(row | {"ticker": ticker or row["name"], "approximateMarketCapUsd": cap})
        actual[sid] = price
        cases.append({"issuerId": issuer, "securityId": sid, "name": row["name"], "ticker": ticker,
                      "approximateMarketCapUsd": cap, "status": status, "observedPrice": price} | proof)

    comparisons = {"allEligibleFundWeighted": summarize(rows, actual, ratio, rules)}
    for label, cap_rule in (("primary", "primaryMinimumApproximateMarketCapUsd"),
                            ("sensitivity", "sensitivityMinimumApproximateMarketCapUsd")):
        floor = rules[cap_rule]
        subset = [row | {"weight": row["approximateMarketCapUsd"]} for row in rows if row["approximateMarketCapUsd"] >= floor]
        comparisons[label] = {"minimumApproximateMarketCapUsd": floor} | summarize(subset, actual, ratio, rules)
    return {"registrationSha256": registration, "forecastSha256": approval["forecastSha256"],
            "formation": start, "terminal": end, "indexPriceRatio": ratio, "cases": cases,
            "statusCounts": dict(Counter(case["status"] for case in cases)), "comparisons": comparisons}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    startup = commands.add_parser("freeze")
    for name in ("formation", "funds", "roster"):
        startup.add_argument(name, type=Path)
    outcome = commands.add_parser("score")
    outcome.add_argument("forecast", type=Path)
    outcome.add_argument("market", type=Path)
    outcome.add_argument("supplemental_market", type=Path)
    guard = outcome.add_mutually_exclusive_group(required=True)
    guard.add_argument("--ledger", type=Path)
    guard.add_argument("--archived", action="store_true")
    args = parser.parse_args()
    if args.command == "freeze":
        result = freeze(args.formation, args.funds, args.roster)
    else:
        result = score(args.forecast, args.market, args.supplemental_market, args.ledger, args.archived)
    report = json.dumps(result, indent=2, sort_keys=True, allow_nan=False) + "\n"
    if args.command == "score" and args.archived:
        assert HASH(report.encode()) == READ(RECEIPT)["scoreSha256"]
    print(report, end="")


if __name__ == "__main__":
    main()
