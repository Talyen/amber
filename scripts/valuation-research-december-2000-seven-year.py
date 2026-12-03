"""Replay the frozen price lead across the 2000–2007 market cycle."""

import argparse
from datetime import date, datetime
from decimal import Decimal
import gzip
import json
import math
from pathlib import Path
import re
import runpy

FORM = runpy.run_path(str(Path(__file__).with_name("valuation-research-december-1996-formation.py")))
BASE = runpy.run_path(str(Path(__file__).with_name("valuation-research-march-2004-growth-price.py")))
READ, HASH, RESEARCH, LEGACY, POWER = (FORM[k] for k in ("READ", "HASH", "RESEARCH", "LEGACY", "POWER"))
REGISTER = RESEARCH / "fair-value-december-2000-seven-year-registration.json"
METHODS = ("fixed8", "fixed10", "pricedGrowth", "revenueAndMargins", "upsideProtected")
NONCASH_OR_SUCCESSOR = {"MRK", "SBC", "VZ", "BMY", "PG", "MO", "TYC", "AOL", "PHA", "BLS", "ABT"}
SMUCKER_NOTICE = "https://www.sec.gov/Archives/edgar/data/91419/000095015202006989/l96177ae10vq.htm"
SPLIT_NOTICES = {
    "MSFT": ("2003-02-18", "February 18, 2003", "https://www.microsoft.com/en-us/investor/FAQ"),
    "XOM": ("2001-07-19", "July 19, 2001", "https://www.sec.gov/Archives/edgar/data/1120913/000094787101501060/ex99-1_112001.txt"),
}


def ge_positions(raw, year):
    start = re.search(rf"S&P 500 INDEX FUND[ \t]*\n[ \t]*\n[ \t]*Schedule of Investments\s+December 31, {year}", raw, re.I)
    assert start is not None
    common = re.split(r"(?im)^\s*(?:Total Common Stock|Short-Term Investments --|Temporary Cash Investments)", raw[start.end():], maxsplit=1)[0]
    result = {}
    pending = None
    for line in common.splitlines():
        item = re.fullmatch(r"([A-Za-z].*?| {2,7}[A-Za-z].*?)[ \t]+([\d,]+)[ \t]+\$?[ \t]*([\d,]+)(?:\([a-z,]+\))?\s*", line)
        if item:
            name = item[1].strip().strip(". ")
            if pending and item[1].startswith(" "):
                name = pending + " " + name
            key = LEGACY["name_key"](name)
            numbers = tuple(int(item[i].replace(",", "")) for i in (2, 3))
            assert key not in result or result[key] == numbers, key
            result[key] = numbers
            pending = None
        else:
            pending = line if re.match(r"^[A-Z][\w ,.&'-]*[a-z&-]$", line) else None
    assert 450 <= len(result) <= 518, len(result)
    return result


def not_mixed(key):
    return key.replace("company", "co").replace("incorporated", "inc").removeprefix("the")


def price_map(positions):
    grouped = {}
    for key, values in positions.items():
        canonical = not_mixed(key)
        grouped[canonical] = values if canonical not in grouped else None
    return grouped


def original_filings(path, issuers, day):
    reports = {}
    for line in path.read_text(encoding="latin-1").splitlines():
        if line.count("|") != 4:
            continue
        cik, name, form, filed, filename = line.split("|")
        cik = cik.zfill(10)
        if cik in issuers and form in ("10-Q", "10-K", "10-K405") and filed < day:
            reports[cik] = max(reports.get(cik, ("",)), (filed, form, filename, name))
    return reports


def old_filing(directory, row, day, *, pre_1998=False):
    filing = row["filing"]
    raw = gzip.decompress((directory / "filings" / (row["issuerId"] + ".txt.gz")).read_bytes())
    assert HASH(raw) == filing["sha256"]
    header, body = raw.decode("latin-1").split("</SEC-HEADER>", 1)
    def has_field(field, expected):
        return re.search(rf"(?m)^\s*{field}:\s*{re.escape(expected)}[ \t]*$", header)
    assert has_field("ACCESSION NUMBER", Path(filing["url"]).stem)
    assert has_field("CENTRAL INDEX KEY", row["issuerId"])
    assert has_field("CONFORMED SUBMISSION TYPE", filing["form"])
    assert has_field("FILED AS OF DATE", filing["date"].replace("-", "")) and filing["date"] < day
    end = datetime.strptime(re.search(r"CONFORMED PERIOD OF REPORT:\s*(\d{8})", header)[1], "%Y%m%d").date()
    months = 12 if filing["form"].startswith("10-K") else 3
    for doc in re.findall(r"(?is)<document>(.*?)</document>", body):
        kind = re.search(r"<TYPE>(\S+)", doc)
        if kind and (kind[1] == filing["form"] or kind[1].startswith("EX-13")):
            text = doc.split("<TEXT>", 1)[1].split("</TEXT>", 1)[0]
            result = LEGACY["statement"](text, end, months, early_layout=True, pre_1998=pre_1998)
            if result:
                table, values = result
                return {"periodEnd": end.isoformat(), "months": months, "document": kind[1], "table": table, "values": values}
    return {"periodEnd": end.isoformat(), "months": months, "values": {}}


def freeze(directory, ledger):
    rules = READ(REGISTER)
    day = rules["formation"]
    history = RESEARCH / "history.json"
    assert HASH(history.read_bytes()) == rules["historySha256"] and HASH(ledger.read_bytes()) == rules["ledgerSha256"]
    for manifest in (history, ledger):
        for reservation in READ(manifest)["reservations"].values():
            if reservation.get("status") != "spent":
                assert rules["terminal"] < reservation["from"] or day > reservation["through"]
    for name, evidence in rules["formationInputs"].items():
        assert HASH((directory / name).read_bytes()) == evidence["sha256"]
    for name, sha in rules["modelInputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == sha

    bank = (directory / "vanguard-2000.txt").read_text(encoding="latin-1")
    positions = re.split(r"500 INDEX FUND\s+SHARES\s+\(000\)", bank, maxsplit=1)[1].split("TOTAL COMMON STOCKS", 1)[0]
    ranked = sorted(FORM["vanguard_positions"](positions).items(), key=lambda item: -item[1][1])
    checks = price_map(ge_positions((directory / "ge-2000.txt").read_text(encoding="latin-1"), 2000))
    candidates = READ(directory / "candidates.json")
    reports = original_filings(directory / "2000-q4.idx", {r["issuerId"] for r in candidates}, day)
    comparison = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    included, excluded = [], []
    for (name, value), row in zip(ranked[:rules["holdingsCount"]], candidates, strict=True):
        assert (name, value) == (row["nameKey"], (row["fundShares"], row["fundValueThousands"]))
        if row["filing"]:
            filing = row["filing"]
            filed, form, filename, issuer = reports[row["issuerId"]]
            assert (filing["date"], filing["form"], filing["url"], filing["issuer"]) == (
                filed, form, "https://www.sec.gov/Archives/" + filename, issuer)
        check = checks.get(not_mixed(name))
        finding = {**row, "weight": row["fundValueThousands"] * 1000, "securityId": "legacy:" + row["ticker"]}
        if row["outsideScope"]:
            reason = "outside-operating-scope"
        elif check is None:
            reason = "second-formation-fund-class-unconfirmed"
        else:
            estimate = Decimal(check[1]) / check[0]
            prices = {(estimate * 16).to_integral_value() / 16, estimate.quantize(Decimal(".01"))}
            verified = {p for p in prices if abs(p * check[0] - check[1]) <= 1 and abs(p * value[0] - finding["weight"]) <= 500}
            filing = old_filing(directory, row, day) if row["filing"] else None
            if len(verified) != 1:
                reason = "two-formation-fund-marks-differ"
            elif not filing or not filing["values"]:
                reason = "comparable-filing-unavailable"
            elif (date.fromisoformat(day) - date.fromisoformat(filing["periodEnd"])).days > rules["maximumFilingAgeDays"]:
                reason = "stale-filing"
            else:
                accounts = filing["values"]
                revenue = accounts["revenue"][0]
                profit = accounts["netIncome"][0]
                if profit[0] <= 0 or revenue[0] <= revenue[1]:
                    reason = "profitable-sales-growth-unverified"
                else:
                    end = date.fromisoformat(filing["periodEnd"])
                    times = (end, end.replace(year=end.year - 1))
                    facts = None
                    if "operatingIncome" in accounts:
                        facts = {term: {**LEGACY["period"](times[i], filing["months"]), "revenue": revenue[i],
                                        "operatingIncome": accounts["operatingIncome"][0][i]}
                                 for i, term in enumerate(("current", "prior"))}
                    stock = float(verified.pop())
                    included.append({**finding, "price": stock, "formationClose": stock,
                                     "source": filing, "formationFundCrosscheck": check,
                                     "facts": facts, "signals": POWER["signals"](facts, comparison)})
                    continue
        excluded.append({**finding, "reason": reason})
    center, forecasts = FORM["forecast_operators"](included, day)
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "formation": day, "terminal": rules["terminal"],
            "center": center, "eligible": forecasts, "excluded": excluded}


def vanguard_terminal(path):
    text = path.read_text(encoding="latin-1")
    start = text.index("Statement of Net Assets</font>")
    stop = text.index("Total Common Stocks", start)
    assert "December 31, 2007" in text[start:start + 6000]
    positions = {}
    pending = ""
    for snippet in LEGACY["ROW"].findall(text[start:stop]):
        cells = list(map(LEGACY["clean"], LEGACY["CELL"].findall(snippet)))
        if len(cells) != 4 or not cells[1]:
            pending = ""
            continue
        if not cells[2] and not cells[3]:
            pending = cells[1]
            continue
        key = LEGACY["name_key"]((pending + " " + cells[1]).strip())
        pending = ""
        if not all(re.fullmatch(r"[\d,]+", v) for v in cells[-2:]):
            continue
        nums = tuple(int(s.replace(",", "")) for s in cells[-2:])
        positions[key] = nums if key not in positions or positions[key] == nums else None
    assert 450 <= len(positions) <= 510, len(positions)
    return price_map({k: v for k, v in positions.items() if v is not None})


def terminal_price(row, directory, fund, crosscheck, index, verified_splits, rules):
    ticker = row["ticker"]
    if ticker in NONCASH_OR_SUCCESSOR:
        return None, "compulsory-action-or-successor-unresolved"
    key = not_mixed(row["nameKey"])
    first, second = fund.get(key), crosscheck.get(key)
    if first is None or second is None:
        return None, "missing-original-class-in-one-terminal-fund"
    nominal = (Decimal(second[1]) / second[0]).quantize(Decimal(".01"))
    if abs(nominal * second[0] - second[1]) > 1 or abs(nominal * first[0] - first[1] * 1000) > 500:
        return None, "terminal-fund-marks-differ"
    file = ticker + ".json"
    if file not in index:
        return None, "daily-chart-unavailable"
    path = directory / file
    assert HASH(path.read_bytes()) == index[file]["sha256"]
    quotes, actions = BASE["series"](path)
    start, end = rules["formation"], rules["terminal"]
    if not all(d in quotes for d in (start, end)):
        return None, "daily-chart-omits-endpoint"
    splits = {d: v for d, v in actions.items() if start < d <= end}
    if splits != verified_splits.get(ticker, {}):
        return None, "daily-splits-unconfirmed-by-independent-notice"
    actual = float(nominal) * math.prod(splits.values())
    gap = abs(actual * quotes[start] / quotes[end] - row["price"])
    if gap > row["price"] * 0.005:
        return None, "daily-chart-ratio-conflicts-with-fund-closes-and-splits"
    return {"actual": actual, "terminalNominal": float(nominal), "splits": splits,
            "strictQuoteAgreement": gap <= 0.015, "originalQuoteGap": gap}, None


def score(path, directory, pin):
    rules = READ(REGISTER)
    assert HASH(path.read_bytes()) == pin
    book = READ(path)
    assert book["registrationSha256"] == HASH(REGISTER.read_bytes())
    index = READ(directory / "source-index.json")
    for file, url in rules["terminalSources"].items():
        assert index[file] == {"url": url, "sha256": HASH((directory / file).read_bytes())}
    notice = directory / "smucker-2002.htm"
    assert index[notice.name] == {"url": SMUCKER_NOTICE, "sha256": HASH(notice.read_bytes())}
    smucker = LEGACY["clean"](notice.read_text(encoding="latin-1"))
    assert all(term in smucker for term in ("June 1, 2002", "Crisco", "for every 50 P&G common shares"))
    verified_splits = {}
    for ticker, (session, named_date, url) in SPLIT_NOTICES.items():
        file = directory / (ticker + "-split.htm")
        assert index[file.name] == {"url": url, "sha256": HASH(file.read_bytes())}
        excerpt = LEGACY["clean"](file.read_text(encoding="latin-1")).casefold()
        assert named_date.casefold() in excerpt and re.search(r"two-for-one|2-for-1", excerpt)
        verified_splits[ticker] = {session: 2.0}
    vanguard = vanguard_terminal(directory / "vanguard-2007.htm")
    ge = price_map(ge_positions((directory / "ge-2007.txt").read_text(encoding="latin-1"), 2007))
    index_prices = READ(directory / "index-closes.json")
    assert HASH((directory / "index-closes.json").read_bytes()) == index["index-closes.json"]["sha256"]
    for item in index_prices.values():
        file = directory / item["file"]
        assert item["url"] == index[file.name]["url"] and HASH(file.read_bytes()) == index[file.name]["sha256"]
        assert f"{item['close']:,.2f}" in file.read_text(encoding="latin-1")
    ratio = index_prices[rules["terminal"]]["close"] / index_prices[rules["formation"]]["close"]
    h = str(rules["horizon"])
    pairs, missing = [], []
    for row in book["eligible"]:
        actual, reason = terminal_price(row, directory, vanguard, ge, index, verified_splits, rules)
        if actual:
            errors = {m: 100 * (row["forecasts"][h][m] - actual["actual"]) / row["price"] for m in METHODS}
            pairs.append({**row, **actual, "errors": errors})
        else:
            missing.append({**row, "reason": reason})
    summarize = FORM["OP"]["PRIOR"]["statistics_for"]
    weight = sum(r["weight"] for r in book["eligible"])
    largest = max(pairs, key=lambda row: row["weight"])
    hurdle = (1.1 ** int(h)) / .8
    winners = {r["ticker"] for r in pairs if r["actual"] > r["price"] * ratio / .8}
    calls = {}
    for m in METHODS:
        flagged = [r["ticker"] for r in pairs if r["forecasts"][h][m] >= r["price"] * hurdle]
        unresolved = [r["ticker"] for r in missing if r["forecasts"][h][m] >= r["price"] * hurdle]
        calls[m] = {"resolvedCalls": flagged, "hits": sorted(winners.intersection(flagged)), "unresolvedCalls": unresolved}
    bounds = {}
    for m in ("fixed8", "fixed10"):
        observed = sum(r["weight"] * (abs(r["errors"]["upsideProtected"]) - abs(r["errors"][m])) for r in pairs)
        width = sum(r["weight"] * 100 * abs(r["forecasts"][h]["upsideProtected"] - r["forecasts"][h][m]) / r["price"] for r in missing)
        bounds[m] = [(observed - width) / weight, (observed + width) / weight]
    strict = [r for r in pairs if r["strictQuoteAgreement"]]
    return {"forecastSha256": pin, "formation": rules["formation"], "terminal": rules["terminal"],
            "eligible": len(book["eligible"]), "matched": len(pairs), "matchedWeightShare": sum(r["weight"] for r in pairs) / weight,
            "metrics": summarize(pairs, METHODS), "strict": len(strict), "strictMetrics": summarize(strict, METHODS),
            "largestIssuer": largest["ticker"], "withoutLargest": summarize([r for r in pairs if r is not largest], METHODS),
            "leadMaeDifferenceBounds": bounds, "indexPriceRatio": ratio, "majorWinners": sorted(winners),
            "calls": calls, "paired": pairs, "missing": missing, "sources": index}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="mode", required=True)
    f = sub.add_parser("freeze")
    f.add_argument("directory", type=Path)
    f.add_argument("ledger", type=Path)
    s = sub.add_parser("score")
    s.add_argument("forecast", type=Path)
    s.add_argument("directory", type=Path)
    s.add_argument("forecast_sha")
    args = cli.parse_args()
    data = freeze(args.directory, args.ledger) if args.mode == "freeze" else score(args.forecast, args.directory, args.forecast_sha)
    print(json.dumps(data, indent=2))
