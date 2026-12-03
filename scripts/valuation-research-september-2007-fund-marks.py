"""Test independently corroborated institutional marks for the 2007–2010 forecast."""

import argparse
from decimal import Decimal
import json
from pathlib import Path
import re
import runpy

from lxml import html

HERE = Path(__file__).resolve().parent
STUDY = runpy.run_path(str(HERE / "valuation-research-september-2007-three-year.py"))
RESEARCH = STUDY["RESEARCH"]
REGISTRATION = RESEARCH / "fair-value-september-2007-fund-marks-registration.json"
RECEIPT = RESEARCH / "fair-value-september-2007-fund-marks-receipt.json"
ORIGINAL_SCORE = RESEARCH / "fair-value-september-2007-three-year-scorecard.json"
READ, HASH, CHECKED = (STUDY[key] for key in ("READ", "HASH", "CHECKED"))
ISSUERS = {
    "AAPL": ("0000320193", "Apple Inc.", "Apple, Inc."),
    "CSCO": ("0000858877", "Cisco Systems Inc.", "Cisco Systems, Inc."),
    "INTC": ("0000050863", "Intel Corp.", "Intel Corp."),
}


def source_marks(folder, rules, receipt):
    raw = {}
    for key in ("formationFund", "terminalFund"):
        reference = rules[key]
        name = reference["file"]
        assert receipt["sources"][name]["url"] == reference["url"]
        raw[key] = CHECKED(folder / name, receipt["sources"][name]["sha256"])
    plain = raw["formationFund"].decode("latin-1")
    normalized = " ".join(plain.split())
    assert "THE GAMCO GROWTH FUND" in normalized.upper()
    assert "SCHEDULE OF INVESTMENTS -- SEPTEMBER 30, 2007 (UNAUDITED)" in normalized
    assert "valued at the last quoted sale price or a market's official closing price" in normalized

    terminal = html.fromstring(raw["terminalFund"])
    text = " ".join(terminal.text_content().split())
    assert "PowerShares QQQ Trust, Series 1Schedule of InvestmentsSeptember 30, 2010" in text
    assert "Portfolio securities are valued at the Nasdaq official closing price" in text
    assert "If there is no Nasdaq official closing price on the day of valuation" in text
    terminal_rows = {}
    for tr in terminal.xpath("//tr"):
        cells = [" ".join(cell.text_content().split()) for cell in tr.xpath("./td|./th")]
        cells = [cell for cell in cells if cell not in ("", "$")]
        if len(cells) == 3 and all(re.fullmatch(r"[\d,]+", cell) for cell in cells[1:]):
            name = cells[0].rstrip("*").strip()
            terminal_rows.setdefault(name, []).append(cells[1:])

    verified = {}
    for ticker, (_, formation_name, terminal_name) in ISSUERS.items():
        pattern = rf"\s*([\d,]+)\s+{re.escape(formation_name)}\+?\.*\s+\$?\s*([\d,]+)\s*"
        formation, = re.findall(pattern, plain, flags=re.M)
        exit_row, = terminal_rows[terminal_name]
        verified[ticker] = {"formation": rounded_mark(formation), "terminal": rounded_mark(exit_row)}
    return verified


def rounded_mark(values):
    shares, value = (int(number.replace(",", "")) for number in values)
    assert shares > 0 and value > 0
    price = (Decimal(value) / shares).quantize(Decimal("0.01"))
    assert abs(price * shares - value) <= Decimal("0.5")
    return {"shares": shares, "valueUsd": value, "impliedPriceUsd": str(price)}


def review(forecast_path, fund_dir, ledger, archived):
    rules = READ(REGISTRATION)
    receipt = READ(RECEIPT)
    registration = HASH(REGISTRATION.read_bytes())
    assert receipt["registrationSha256"] == registration
    formation, terminal = rules["formation"], rules["terminal"]
    if not archived:
        STUDY["SCORER"]["check_custody"](ledger, formation, terminal)
    original_rules = json.loads(CHECKED(STUDY["REGISTRATION"], rules["originalRegistrationSha256"]))
    original = json.loads(CHECKED(ORIGINAL_SCORE, rules["originalScorecardSha256"]))
    forecast = json.loads(CHECKED(forecast_path, rules["forecastSha256"]))
    assert original["forecastSha256"] == rules["forecastSha256"]
    assert all((report["formation"], report["terminal"]) == (formation, terminal)
               for report in (original_rules, original, forecast))
    cases = {row["securityId"]: row for row in original["cases"]}
    included = forecast["included"]
    assert cases.keys() == {row["securityId"] for row in included}

    marks = source_marks(fund_dir, rules, receipt)
    rows, prices, audit = [], {}, []
    for row in included:
        security = row["securityId"]
        case = cases[security]
        ticker = case["ticker"]
        assert row["issuerId"] == case["issuerId"]
        rows.append(row | {"ticker": ticker or row["name"], "approximateMarketCapUsd": case["approximateMarketCapUsd"]})
        prices[security] = case["observedPrice"]
        if case["status"] != "formation-ratio-disagreement":
            continue
        assert prices[security] is None and case["confirmedSplits"] == {} and ISSUERS[ticker][0] == case["issuerId"]
        evidence = marks[ticker]
        first = Decimal(evidence["formation"]["impliedPriceUsd"])
        last = Decimal(evidence["terminal"]["impliedPriceUsd"])
        agrees = first == Decimal(str(row["price"])) and last == Decimal(str(case["fundClose"]))
        if agrees:
            prices[security] = float(last)
        audit.append({"issuerId": case["issuerId"], "ticker": ticker, "securityId": security,
                      "originalImpliedFormationUsdPerShare": case["impliedFormationClose"],
                      "originalFundFormationUsdPerShare": row["price"], "originalFundTerminalUsdPerShare": case["fundClose"],
                      "agreesAtBothEndpoints": agrees, "fundEvidence": evidence})
    assert {row["ticker"] for row in audit} == marks.keys(), "Each original daily disagreement needs a recorded source check."

    comparisons = {}
    for label in ("primary", "sensitivity"):
        floor = original["comparisons"][label]["minimumApproximateMarketCapUsd"]
        applicable = [row | {"weight": row["approximateMarketCapUsd"]} for row in rows if row["approximateMarketCapUsd"] >= floor]
        assessed = STUDY["summarize"](applicable, prices, original["indexPriceRatio"], original_rules)
        fields = ("eligible", "matched", "matchedEligibleWeightShare", "metrics", "leadMaeDifferenceBoundsPp",
                  "majorIndexWinners", "calls", "withoutLargest")
        comparisons[label] = {"minimumApproximateMarketCapUsd": floor,
                              "originalDailyQualified": original["comparisons"][label]["matched"],
                              **{key: assessed[key] for key in fields},
                              "sameSizePicks": {
                                  method: {key: data[key] for key in ("hits", "misses", "unresolved")}
                                  for method, data in assessed["sameSize"]["methods"].items()
                              }}
    return {"registrationSha256": registration, "formation": formation, "terminal": terminal,
            "forecastSha256": rules["forecastSha256"], "originalScorecardSha256": rules["originalScorecardSha256"],
            "priceSourceChecks": audit, "comparisons": comparisons}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("forecast", type=Path)
    parser.add_argument("funds", type=Path)
    guard = parser.add_mutually_exclusive_group(required=True)
    guard.add_argument("--ledger", type=Path)
    guard.add_argument("--archived", action="store_true")
    args = parser.parse_args()
    report = json.dumps(review(args.forecast, args.funds, args.ledger, args.archived),
                        indent=2, sort_keys=True, allow_nan=False) + "\n"
    if args.archived:
        assert HASH(report.encode()) == READ(RECEIPT)["scoreSha256"]
    print(report, end="")
