"""Screen public FINRA OTC transfer notices against the frozen June 2020 roster."""

import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from math import fsum
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from urllib.request import Request, urlopen


STUDY = "historical-ranking-2020q2"
RESEARCH = Path(__file__).resolve().parents[1] / "research" / "valuation"
SOURCE = "https://api.finra.org/data/group/otcMarket/name/otcDailyList"
LANDING = "https://otce.finra.org/otce/DailyList/archives"
REASON = "Market Center Change Delisted from "
FIELDS = ("calendarDay", "dailyListDatetime", "OTCDailyListID", "newSymbolCode", "oldSymbolCode",
          "oldSecurityDescription", "dailyListEventCode", "dailyListReasonDescription", "exDate", "commentText")
SYMBOL_AFTER_MOVE = re.compile(r"\bMarket Move Symbol\s*[:=-]?\s*([A-Z][A-Z0-9.\-]{0,9})(?=\s|$|[,;)])", re.I)
SYMBOL_IN_BRACKETS = re.compile(r"\b(?:Moved|Moving) from (?:the )?[^\[\]()]{1,45}[\[(]\s*([A-Z][A-Z0-9.\-]{0,9})\s*[\])]", re.I)


def read(path):
    raw = path.read_bytes()
    return json.loads(raw), sha256(raw).hexdigest()


def query(first, last):
    return {"limit": 2000,
            "dateRangeFilters": [{"fieldName": "calendarDay", "startDate": first, "endDate": last}],
            "compareFilters": [{"fieldName": "dailyListReasonDescription", "fieldValue": REASON.strip(),
                                "compareType": "BEGINS_WITH"}], "fields": list(FIELDS)}


def screen(archive, capture):
    directory = archive / STUDY
    formation, formation_sha = read(directory / "formation.json")
    frozen, _ = read(RESEARCH / f"{STUDY}-freeze.json")
    market, market_sha = read(directory / "private-market-positions.json")
    alerts, alerts_sha = read(RESEARCH / f"{STUDY}-nasdaq-alerts.json")
    if {frozen["formationSha256"], market["formationSha256"], alerts["formationSha256"]} != {formation_sha}:
        raise ValueError("The data sources refer to different frozen cohorts")
    policy = formation["policy"]
    first, last = (policy[field][:10] for field in ("decisionAt", "portfolioExitAt"))
    payload = query(first, last)
    cache = directory / "finra-otc-transfer-screen"
    if capture:
        if cache.exists():
            raise FileExistsError(f"The original FINRA response is already archived at {cache}")
        request = Request(SOURCE, data=json.dumps(payload).encode(), headers={"Accept": "application/json",
            "Content-Type": "application/json", "Origin": "https://otce.finra.org", "Referer": LANDING,
            "User-Agent": "Amber Research (research@amberstocks.com)"})
        with urlopen(request, timeout=20) as response:
            raw = response.read(2 * 1024 * 1024 + 1)
            total = int(response.headers["Record-Total"])
        if len(raw) > 2 * 1024 * 1024 or len(json.loads(raw)) != total:
            raise ValueError("FINRA did not supply a complete response in the requested limit")
        with TemporaryDirectory(prefix="finra-transfer-", dir=directory) as temporary:
            staging = Path(temporary) / "complete"
            staging.mkdir()
            (staging / "response.json").write_bytes(raw)
            (staging / "request.json").write_text(json.dumps({"url": SOURCE, "query": payload, "reportedTotal": total,
                "responseSha256": sha256(raw).hexdigest()}, indent=2) + "\n")
            staging.rename(cache)
    pin, _ = read(cache / "request.json")
    notices, response_sha = read(cache / "response.json")
    if pin != {"url": SOURCE, "query": payload, "reportedTotal": len(notices), "responseSha256": response_sha}:
        raise ValueError("The archived response does not match the pinned request")
    if len({row["OTCDailyListID"] for row in notices}) != len(notices) or any(
        set(row) != set(FIELDS) or not first <= row["calendarDay"] <= last or
        not row["dailyListReasonDescription"].startswith(REASON) for row in notices
    ):
        raise ValueError("Invalid FINRA notice identity, date, or reason")

    by_ticker = defaultdict(list)
    for position in formation["securities"]:
        by_ticker[position["ticker"]].append(position)
    market_by_security = {row["securityId"]: row for row in market["positions"]}
    if len(market_by_security) != frozen["eligibleIssuers"] or len(formation["securities"]) != frozen["eligibleIssuers"]:
        raise ValueError("The source screen did not retain the entire frozen universe")
    matched = defaultdict(list)
    for notice in sorted(notices, key=lambda row: (row["calendarDay"], row["OTCDailyListID"])):
        comment = notice["commentText"] or ""
        prior_symbols = {match[1].upper() for pattern in (SYMBOL_AFTER_MOVE, SYMBOL_IN_BRACKETS) for match in pattern.finditer(comment)}
        otc_symbol = notice["newSymbolCode"] or notice["oldSymbolCode"]
        for ticker in prior_symbols | {otc_symbol}:
            for row in by_ticker.get(ticker, ()):
                matched[row["securityId"]].append({"noticeId": notice["OTCDailyListID"], "noticeDate": notice["calendarDay"],
                    "effectiveDate": (notice["exDate"] or "")[:10] or None,
                    "basis": "stated-listed-symbol" if ticker in prior_symbols else "same-symbol-label",
                    "otcSymbol": otc_symbol})
    by_size = {size: {"frozen": sum(row["size"] == size for row in formation["securities"]),
        "potentialSecCommonExit": sum(row["size"] == size and row["secPotentialCommonShareExit"] for row in market_by_security.values()),
        "tickerLeads": sum(market_by_security[sid]["size"] == size for sid in matched),
        "leadsWithSecCommonExitFlag": sum(market_by_security[sid]["size"] == size and
            market_by_security[sid]["secPotentialCommonShareExit"] for sid in matched)} for size in ("large", "mid", "small")}
    comparisons = {}
    portfolios = formation["portfolios"]
    for size in ("mid", "small"):
        cash_name = f"neutral-{size}-normalized-cash-yield"
        cash = {row["securityId"]: row["weight"] for row in portfolios[cash_name]["intended"]}
        for name in ("fair-value-gap", "shareholder-irr"):
            model_name = f"neutral-{size}-{name}"
            model = {row["securityId"]: row["weight"] for row in portfolios[model_name]["intended"]}
            keys = (cash.keys() | model.keys()) & matched.keys()
            weights = {sid: cash.get(sid, 0) - model.get(sid, 0) for sid in sorted(keys) if cash.get(sid, 0) != model.get(sid, 0)}
            overlap = alerts["comparisons"][f"{cash_name}-versus-{model_name}"]["differentialWeights"].keys()
            extra = {sid: weight for sid, weight in weights.items() if sid not in overlap}
            comparisons[f"{cash_name}-versus-{model_name}"] = {"leadCount": len(weights),
                "absoluteDifferentialWeight": fsum(map(abs, weights.values())), "additionalToAlertScreen": len(extra),
                "additionalAbsoluteDifferentialWeight": fsum(map(abs, extra.values()))}
    return {"schemaVersion": 1, "window": {"first": first, "last": last}, "source": pin,
        "landingPage": LANDING, "formationSha256": formation_sha, "marketAvailabilitySha256": market_sha,
        "nasdaqAlertScreenSha256": alerts_sha, "noticeCountsByExchange": dict(Counter(row["dailyListReasonDescription"][len(REASON):] for row in notices)),
        "bySize": by_size, "statedListedSymbolLeads": sum(any(row["basis"] == "stated-listed-symbol" for row in rows) for rows in matched.values()),
        "comparisons": comparisons, "positions": matched,
        "interpretation": "Transfer notices are discovery leads. Ticker matches do not establish the traded class, an executable OTC price or a shareholder payoff."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--capture", action="store_true")
    args = parser.parse_args()
    print(json.dumps(screen(args.archive, args.capture), indent=2, sort_keys=True))
