"""Replay the frozen December 1996 company forecasts at the December 2001 close."""

import argparse
from collections import Counter
import json
from pathlib import Path
import re
import runpy

HERE = Path(__file__).resolve().parent
OLDER = runpy.run_path(str(HERE / "valuation-research-december-1996-score.py"))
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
RANK = runpy.run_path(str(HERE / "valuation-research-shortlist-ranking.py"))
CUSTODY = runpy.run_path(str(HERE / "valuation-research-broad-december-2021-score.py"))["check_custody"]
READ, HASH, RESEARCH = (OLDER[key] for key in ("READ", "HASH", "RESEARCH"))
REGISTER = RESEARCH / "fair-value-december-1996-five-year-registration.json"
RECEIPT = RESEARCH / "fair-value-december-1996-five-year-receipt.json"
LEAD, GROWTH, CAP = "upsideProtected", "pricedGrowth", "equalBlendCappedAt40Pct"
METHODS = (LEAD, GROWTH, CAP, "fixed8", "fixed10")
FUNDS = {"etrade-2001.txt": "https://www.sec.gov/Archives/edgar/data/1073005/0000935069-02-000113.txt",
         "vanguard-2001.txt": "https://www.sec.gov/Archives/edgar/data/36405/0000932471-02-000470.txt"}
ALIASES = OLDER["ALIASES"] | {"MO": ("philipmorriscompaniesinc", "philipmorriscosinc")}
WITHHOLD = {name: OLDER["WITHHOLD"][name] for name in ("BMY", "GTE", "HPQ")}


def fund_positions(packet):
    two_funds = [(packet / name).read_text(encoding="latin-1") for name in FUNDS]
    assert all(re.search(r"CONFORMED PERIOD OF REPORT:\s*20011231", raw) for raw in two_funds)
    first, second = two_funds
    first = first.split("S&P 500 INDEX MASTER PORTFOLIO\nSCHEDULE OF INVESTMENTS\nDecember 31, 2001", 1)[1]
    first = first.split("        TOTAL COMMON STOCKS", 1)[0]
    share_lines = re.findall(r"(?m)^ {6,}(\S.*?) {3,}(?:\d{1,2} {3,})?(\d[\d,]*) +\$? *(\d[\d,]*)[ \t]*$", first)
    clean = OLDER["FORM"]["LEGACY"]["name_key"]
    etrade = {clean(name): tuple(int(value.replace(",", "")) for value in (shares, market))
              for name, shares, market in share_lines}
    assert 485 <= len(etrade) <= 515 and len(etrade) == len(share_lines)
    second = second.split("500 INDEX FUND                                             SHARES", 1)[1].split("TOTAL COMMON STOCKS", 1)[0]
    vanguard = OLDER["FORM"]["vanguard_positions"](second)
    assert 485 <= len(vanguard) <= 515
    return etrade, vanguard


def price_rules(row, rule, horizon):
    original = row["forecasts"][str(horizon)]
    limit = row["price"] * rule["adjustmentCapAsShareOfFormationPrice"]
    spread = rule["growthWeight"] * (original[GROWTH] - original[LEAD])
    return {m: original[m] for m in METHODS if m != CAP} | {CAP: original[LEAD] + max(-limit, min(limit, spread))}


def score_view(rows, formation, rate, discount, horizon, rank):
    engine = STYLE["ENGINE"]
    windows = {formation: rows}
    output = STYLE["report_methods"](windows, METHODS, rate, discount, horizon)
    selection = RANK["compare"](windows, METHODS, horizon, rate, discount, rank)
    largest = max(rows, key=lambda r: (r["weight"], r["issuerId"]))
    matched = [row for row in rows if row["observed"] is not None]
    strict = [row for row in matched if row["strictChartAgreement"]]
    without = [row for row in matched if row is not largest]
    bounds = {control: engine["date_loss_bounds"](
        {"paired": matched, "unresolved": [row for row in rows if row["observed"] is None]}, CAP, control)["maePp"]
              for control in (LEAD, "fixed8", "fixed10")}
    threshold = (1 + rate) ** horizon / (1 - discount)
    return {"eligible": len(rows), "matched": len(matched), "matchedCapitalShare": output["coverageByFormation"][formation]["matchedEligibleCapitalShare"],
            "absolutePriceErrorPp": {m: values["maePp"] for m, values in output["error"].items()},
            "strictChartMatches": len(strict), "strictChartPriceErrorPp": {
                m: record["maePp"] for m, record in engine["losses"](strict, METHODS).items()} if strict else {},
            "withoutLargestIssuer": largest["ticker"], "withoutLargestPriceErrorPp": {
                m: record["maePp"] for m, record in engine["losses"](without, METHODS).items()} if without else {},
            "legacyCappedMaeDifferenceBounds": bounds, "observedMajorWinners": selection["observedWinners"],
            "equalSizePicks": selection["picksPerMethod"], "equalSizeVerifiedWinners": {
                m: values["hits"] for m, values in selection["methods"].items()},
            "fixedDiscountCalls": {m: sum(r["forecasts"][m] >= r["price"] * threshold for r in rows) for m in METHODS}}


def score(forecast_path, packet, ledger):
    reg = READ(REGISTER)
    pins = {p: STYLE["RANGES"]["verified"](RESEARCH / p, digest) for p, digest in reg["inputs"].items()}
    retained = READ(RECEIPT)
    registration = HASH(REGISTER.read_bytes())
    assert retained["registrationSha256"] == registration
    assert retained["custodyLedgerSha256"] == reg["custodyLedgerSha256"]
    start, terminal, horizon = (reg[k] for k in ("formation", "terminal", "horizon"))
    if ledger is not None:
        assert HASH(ledger.read_bytes()) == reg["custodyLedgerSha256"]
        CUSTODY(ledger, start, terminal)
    forecast_sha = pins["fair-value-december-1996-seven-year-freeze.json"]["objects"]["forecast.json"]
    frozen = STYLE["RANGES"]["verified"](forecast_path, forecast_sha)
    assert frozen["formation"] == start and len(frozen["eligible"]) == 21
    for name, source in retained["files"].items():
        assert HASH((packet / name).read_bytes()) == source["sha256"], name
    urls = {name: source["url"] for name, source in retained["files"].items() if source["url"] is not None}
    assert all(urls[name] == path for name, path in FUNDS.items())
    funds, wiki = fund_positions(packet), READ(packet / "wiki-actions.json")
    index_reader = OLDER["INTERIM"]["CHART"]["chart_data"]
    index, _ = index_reader(packet / "^GSPC.json")
    ratio = index[terminal] / index[start]
    rule = pins["fair-value-capped-transfer-registration.json"]["candidates"][CAP]
    benchmark = pins["fair-value-undervaluation-registration.json"]
    rank = pins["fair-value-shortlist-ranking-registration.json"]
    rate, discount = benchmark["benchmarkRates"][0], benchmark["minimumDiscount"]
    rows, evidence = [], []
    for row in frozen["eligible"]:
        result, reason = OLDER["verified_price"](row, packet, (start, terminal), funds, urls, wiki,
                                                aliases=ALIASES, withhold=WITHHOLD)
        filing = row["source"]["incomeStatement"]
        old = None if filing is None else filing["values"]["revenue"][0]
        grows = bool(old and old[0] > old[1] > 0)
        observed = result["actual"] if result else None
        rows.append(row | {"forecasts": price_rules(row, rule, horizon), "name": row["ticker"], "observed": observed,
                           "subsample": grows, "indexRatio": ratio, "strictChartAgreement": bool(result and result["strictChartAgreement"])})
        evidence.append({"ticker": row["ticker"], "positiveComparableRevenueGrowth": grows, "terminalOriginalSharePrice": observed,
                         "splitFactor": result["splitFactor"] if result else None, "reasonWithheld": reason})
    growers = sorted((row for row in rows if row["subsample"]), key=lambda row: (-row["weight"], row["issuerId"]))
    views = {"allOperating": rows, "profitableGrowers": growers, "largestFiveGrowers": growers[:5]}
    return {"registrationSha256": registration, "frozenForecastSha256": forecast_sha,
            "formation": start, "terminal": terminal, "indexRatio": ratio,
            "comparisons": {name: score_view(subset, start, rate, discount, horizon, rank) for name, subset in views.items()},
            "outcomeCoverage": dict(Counter(row["reasonWithheld"] or "matched" for row in evidence)), "companyEvidence": evidence}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("forecast", type=Path)
    parser.add_argument("packet", type=Path)
    custody = parser.add_mutually_exclusive_group(required=True)
    custody.add_argument("--ledger", type=Path)
    custody.add_argument("--archived", action="store_true")
    args = parser.parse_args()
    raw = json.dumps(score(args.forecast, args.packet, args.ledger), indent=2, sort_keys=True, allow_nan=False) + "\n"
    if args.archived:
        assert HASH(raw.encode()) == READ(RECEIPT)["scoreSha256"]
    print(raw, end="")
