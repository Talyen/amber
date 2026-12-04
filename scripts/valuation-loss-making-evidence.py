"""Build portable cloud formation inputs and five-year endpoint observations from public records.

The forecast and score can be replayed offline from the checked-in JSON packets.
This evidence builder uses the locally archived SEC Companyfacts and submissions,
WCLD N-PORT, pinned DoltHub close pages, and the existing dated Amber freezes.
"""

import csv
import gzip
import json
import runpy
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import date
from pathlib import Path
from statistics import median

model = runpy.run_path(str(Path(__file__).with_name("valuation-loss-making.py")))
D = Path(".valuation-backtest/loss-making-five-year")
A = Path(".valuation-backtest/operating-size-horizons-2021q1")
REVENUE = (
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "Revenues",
    "SalesRevenueNet",
    "RevenueFromContractWithCustomerIncludingAssessedTax",
)
BASIC = (
    "WeightedAverageNumberOfSharesOutstandingBasic",
    "WeightedAverageNumberOfShareOutstandingBasicAndDiluted",
)
CLOUD_DAY = "2021-03-31"
DATES = {
    "2014-09-30": "2019-09-30",
    "2020-06-30": "2025-06-30",
    "2020-09-30": "2025-09-30",
    CLOUD_DAY: "2026-03-31",
}


def facts(cik):
    return json.load(gzip.open(D / (cik + ".json.gz")))["facts"]["us-gaap"]


def annual(data, tags, end, accession=None, instant=False):
    for tag in tags:
        found = []
        units = data.get(tag, {}).get("units", {})
        for item in units.get(
            "shares"
            if "SharesOutstanding" in tag or "ShareOutstanding" in tag
            else "USD",
            [],
        ):
            if item["end"] != end or (accession and item["accn"] != accession):
                continue
            if instant != ("start" not in item):
                continue
            if (
                not instant
                and not 350
                <= (date.fromisoformat(end) - date.fromisoformat(item["start"])).days
                <= 380
            ):
                continue
            found.append(item)
        if found:
            first = min(found, key=lambda i: (i["filed"], i["accn"]))
            return first["val"] / 1e6
    return None


def cloud():
    roster = model["read"]("sources")["cloudRoster"]
    positions = ET.parse(D / "wcld.xml").findall(".//{*}invstOrSec")
    filed_ids = [p.find("{*}identifiers/{*}isin").get("value") for p in positions]
    if filed_ids != [r["isin"] for r in roster]:
        raise ValueError("Cloud issuer mapping differs from filed holdings")
    if any(r["accepted"] > "2021-03-31 16:00:00" for r in roster if "accepted" in r):
        raise ValueError("Cloud formation includes an unavailable filing")
    quotes = {}
    for day in ("2020-09-30", CLOUD_DAY):
        vintage = "2020q3" if day == "2020-09-30" else "2021q1"
        folder = Path(
            f".valuation-backtest/operating-size-horizons-{vintage}/inputs/market"
        )
        quotes[day] = {
            i["act_symbol"]: float(i["close"])
            for p in folder.glob(day + "-dolt*.json")
            for i in json.loads(p.read_text())["rows"]
        }
    candidates, exclusions = [], {}
    for holding in roster:
        t = holding["ticker"]
        if "cik" not in holding or not holding["isin"].startswith("US"):
            exclusions[t] = "outside US issuer scope or non-equity"
            continue
        if (
            abs(quotes["2020-09-30"].get(t, -100) - holding["septPrice"]) > 0.015
            or t not in quotes[CLOUD_DAY]
        ):
            exclusions[t] = "unmatched holding mark"
            continue
        cik, acc = holding["cik"], holding["accession"]
        raw = facts(cik)
        end = date.fromisoformat(
            holding["period"][:4]
            + "-"
            + holding["period"][4:6]
            + "-"
            + holding["period"][6:]
        )
        # SEC index dates can use the month end for a 52/53-week fiscal calendar.
        fiscal_ends = {
            date.fromisoformat(i["end"])
            for tag in REVENUE
            for i in raw.get(tag, {}).get("units", {}).get("USD", [])
            if i["accn"] == acc
            and "start" in i
            and abs((date.fromisoformat(i["end"]) - end).days) <= 6
            and 350
            <= (date.fromisoformat(i["end"]) - date.fromisoformat(i["start"])).days
            <= 380
        }
        if len(fiscal_ends) == 1:
            end = fiscal_ends.pop()
        if not 0 <= (date.fromisoformat(CLOUD_DAY) - end).days <= 185:
            exclusions[t] = "annual filing older than 185 days"
            continue
        periods = {
            i["end"]
            for tag in REVENUE
            for i in raw.get(tag, {}).get("units", {}).get("USD", [])
            if i["accn"] == acc
            and 350 <= (end - date.fromisoformat(i["end"])).days <= 380
        }
        old = next(
            (
                annual(raw, REVENUE, d, acc)
                for d in sorted(periods)
                if annual(raw, REVENUE, d, acc)
            ),
            None,
        )

        def get(tags, instant=False):
            return annual(raw, tags, end.isoformat(), acc, instant)

        sales, ebit, net = (
            get(REVENUE),
            get(("OperatingIncomeLoss",)),
            get(
                (
                    "NetIncomeLoss",
                    "NetIncomeLossAvailableToCommonStockholdersBasic",
                    "ProfitLoss",
                )
            ),
        )
        shares, cash = (
            get(BASIC),
            get(("CashAndCashEquivalentsAtCarryingValue", "Cash"), True),
        )
        # The annual DDOG XBRL share tag conflicts with the rendered consolidated
        # EPS denominator. Values throughout this study are in millions.
        if acc == "0001564590-21-009770":
            shares = 300.350
        balance = holding.get("balanceSheet")
        if balance:
            cash_items = [
                i["millions"] for i in balance["items"] if i["kind"] == "cash"
            ]
            if not cash_items:
                raise ValueError("Missing balance-sheet cash for " + t)
            cash = sum(cash_items)
        if (
            None in [sales, ebit, net, shares, cash, old]
            or min(sales, shares, old) <= 0
        ):
            exclusions[t] = "missing comparable consolidated financials"
            continue
        if not balance:
            cash += (
                get(
                    (
                        "ShortTermInvestments",
                        "MarketableSecuritiesCurrent",
                        "AvailableForSaleSecuritiesCurrent",
                        "ShortTermInvestmentsAndOtherCurrentAssets",
                    ),
                    True,
                )
                or 0
            )
        debt_long = get(
            (
                "LongTermDebtNoncurrent",
                "LongTermDebtAndFinanceLeaseObligationsNoncurrent",
                "ConvertibleDebtNoncurrent",
                "ConvertibleNotesPayable",
                "ConvertibleDebt",
                "LongTermDebt",
            ),
            True,
        )
        debt_current = get(
            (
                "LongTermDebtCurrent",
                "LongTermDebtAndFinanceLeaseObligationsCurrent",
                "ConvertibleDebtCurrent",
            ),
            True,
        )
        debt = (
            (debt_long or 0)
            + (debt_current or 0)
            + (get(("ShortTermBorrowings",), True) or 0)
        )
        if balance:
            debt = sum(i["millions"] for i in balance["items"] if i["kind"] == "debt")
        price = quotes[CLOUD_DAY][t]
        if price * shares < 1000:
            exclusions[t] = "below $1B on weighted-average basic share proxy"
            continue
        candidates.append(
            dict(
                date=CLOUD_DAY,
                ticker=t,
                cik=cik,
                security="ISIN:" + holding["isin"],
                sic=holding["sic"],
                end=end.isoformat(),
                accession=acc,
                accepted=holding["accepted"],
                sales=sales,
                growth=sales / old - 1,
                ebit=ebit,
                net=net,
                cash=cash,
                debt=debt,
                shareBasis="annual weighted-average basic",
                balanceSource=balance["url"] if balance else acc,
                shares=shares,
                price=price,
            )
        )
    peers = [r for r in candidates if min(r["ebit"], r["net"]) > 0]
    quantile = model["quantile"]
    multiples = [
        (r["price"] * r["shares"] + r["debt"] - r["cash"]) / r["sales"] for r in peers
    ]
    assert len(peers) >= 5 and min(multiples) > 0
    companies = [r for r in candidates if min(r["ebit"], r["net"]) <= 0]
    for r in companies:
        r["peers"] = dict(
            n=len(peers),
            sicDigits=None,
            margin=[
                quantile([p["ebit"] / p["sales"] for p in peers], q)
                for q in (0.25, 0.5, 0.75)
            ],
            multiple=median(multiples),
        )
    model["write"](
        "cloud",
        dict(
            source="https://www.sec.gov/Archives/edgar/data/1350487/000175272420248324/primary_doc.xml",
            rosterSha256=model["fingerprint"](D / "wcld.xml"),
            exclusions=exclusions,
            profitablePeerTickers=[r["ticker"] for r in peers],
            companies=companies,
        ),
    )


# Cash consideration verified against each issuer's consummation 8-K.
CASH = dict(
    AAWW=102.50,
    AVLR=93.50,
    BBBY=0,
    COUP=81,
    EVBG=35,
    HA=18,
    HSKA=120,
    KAMN=46,
    KRA=46.50,
    LOGM=86.05,
    MDLA=34,
    MTSC=58.50,
    PFPT=176,
    PLAN=63.75,
    PS=22.50,
    SMAR=56.50,
    SRCL=62,
    SVMK=9.46,
    TGI=26,
    TRHC=10.50,
    TVTY=32.50,
    TWOU=0,
    WORK=26.79,
    WRK=5,
    ZEN=77.50,
)
STOCK = {"WORK": ("CRM", 0.0776), "WRK": ("SW", 1)}
# Continuing-holder prices alone omit distributions in these formation windows.
REVIEW = {
    "CFX",
    "NCR",
    "WDC",
    "T",
    "ZBH",
    "POST",
    "EBAY",
    "CZR",
    "WBA",
    "SGMS",
    "ECL",
    "LDOS",
    "WH",
    "TRN",
}
ALIASES = {"GPS": "GAP", "MLHR": "MLKN", "SQ": "XYZ", "ERI": "CZR"}


def actual_financials(r, split):
    raw = facts(r["cik"])
    origin = date.fromisoformat(r["end"])
    target = origin.replace(
        year=origin.year + 5,
        day=min(origin.day, 28) if origin.month == 2 else origin.day,
    )
    choices = []
    for tag in REVENUE:
        for i in raw.get(tag, {}).get("units", {}).get("USD", []):
            if i.get("form") not in ("10-K", "10-K/A") or "start" not in i:
                continue
            end = date.fromisoformat(i["end"])
            gap = abs((end - target).days)
            if (
                gap <= 100
                and 350 <= (end - date.fromisoformat(i["start"])).days <= 380
                and i["filed"] <= "2026-12-03"
            ):
                choices.append((gap, i["filed"], i["end"], i["accn"]))
    if not choices:
        return {}
    _, filing, end, acc = min(choices)
    sales = annual(raw, REVENUE, end, acc)
    ebit = annual(raw, ("OperatingIncomeLoss",), end, acc)
    if not sales or sales <= 0:
        return {}
    years = (date.fromisoformat(end) - origin).days / 365.25
    metrics = dict(
        fiscalEnd=end, accession=acc, filed=filing, revenue=sales, years=years
    )
    if ebit is not None:
        metrics["margin"] = ebit / sales
    # Compare a like measure at both ends. Missing consolidated shares or an
    # intervening split in an annual averaging window precludes a dilution score.
    if "shareBasis" in r:
        shares = annual(raw, BASIC, end, acc)
    else:
        shares = annual(raw, ("CommonStockSharesOutstanding",), end, acc, True)
    if shares and shares > 0 and split(r["ticker"], r["end"], filing) == 1:
        metrics["shares"] = shares
    return metrics


def outcomes():
    companies = (
        model["read"]("formation")["companies"] + model["read"]("cloud")["companies"]
    )
    marks = {
        (i["act_symbol"], i["date"]): float(i["close"])
        for path in D.glob("marks-*.json")
        for i in json.loads(path.read_text())["rows"]
    }
    tables = defaultdict(list)
    tickers = {r["ticker"] for r in companies}
    with (A / "split-vintage.csv").open() as f:
        for row in csv.DictReader(f):
            if row["act_symbol"] not in tickers:
                continue
            tables[row["act_symbol"]].append(
                (row["ex_date"], float(row["to_factor"]) / float(row["for_factor"]))
            )

    def split(t, start, stop):
        value = 1
        for day, factor in tables[t]:
            if start < day <= stop:
                value *= factor
        return value

    closing = model["read"]("sources")["closings"]
    observed = []
    for r in companies:
        t, day, cik = r["ticker"], r["date"], r["cik"]
        end = DATES[day]
        d = json.load(gzip.open(D / (cik + "-sub.json.gz")))
        recent = d["filings"]["recent"]
        at_endpoint = any(
            form == "10-K"
            and end[:4] in (period[:4], str(int(period[:4]) + 1) if period else "")
            and doc.lower().startswith(t.lower() + "-")
            for form, period, doc in zip(
                recent["form"], recent["reportDate"], recent["primaryDocument"]
            )
        )
        row = dict(date=day, cik=cik, ticker=t, end=end)
        symbol = ALIASES.get(t, t)
        if t in CASH and day < closing[t]["filed"] <= end:
            value = CASH[t]
            if t in STOCK:
                to, ratio = STOCK[t]
                terminal_mark = marks.get((to, end))
                value = (
                    value + ratio * terminal_mark if terminal_mark is not None else None
                )
            if value is not None:
                row.update(
                    kind="cancellation" if value == 0 else "acquisition",
                    price=value * split(t, day, closing[t]["filed"]),
                    source=closing[t]["url"],
                )
        elif (
            t not in REVIEW
            and (symbol in d["tickers"] or at_endpoint)
            and (symbol, end) in marks
        ):
            row.update(
                kind="close",
                price=marks[(symbol, end)] * split(t, day, end),
                marketSymbol=symbol,
            )
        if "price" not in row:
            row["kind"] = "unresolved security, distribution or close"
        if row["kind"] not in ("acquisition", "cancellation") and t not in REVIEW:
            row.update(actual_financials(r, split))
        observed.append(row)
    model["write"](
        "outcomes",
        dict(
            marketRevision="slqdfati3pid08mhdgcva29g1a5mfshh",
            marketSource="https://www.dolthub.com/repositories/post-no-preference/stocks",
            splitsSha256=model["fingerprint"](A / "split-vintage.csv"),
            observations=observed,
        ),
    )


if __name__ == "__main__":
    cloud()
    outcomes()
