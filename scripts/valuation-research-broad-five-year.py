"""Cross-check five-year prices for the frozen, broad SPY operating-company replay."""

import argparse
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
import gzip
import json
import math
from pathlib import Path
import re
import runpy
from zoneinfo import ZoneInfo

SCRIPTS = Path(__file__).resolve().parent
BROAD = runpy.run_path(str(SCRIPTS / "valuation-research-broad-operating.py"))
ADDITIONAL = runpy.run_path(str(SCRIPTS / "valuation-research-additional-five-year.py"))
NASDAQ = runpy.run_path(str(SCRIPTS / "valuation-research-historical-nasdaq-alerts.py"))
SEC = runpy.run_path(str(SCRIPTS / "valuation-research-historical-market-coverage.py"))
RESEARCH = BROAD["RESEARCH"]
REGISTER = RESEARCH / "fair-value-broad-five-year-registration.json"
READ, HASH = BROAD["READ"], BROAD["HASH"]
INTERIM = ADDITIONAL["INTERIM"]
ZONE = ZoneInfo("America/New_York")


def checked(path, expected):
    content = path.read_bytes()
    if HASH(content) != expected:
        raise ValueError(f"Unexpected source digest for {path.name}")
    return content


def archive_splits(action, security, start, through, end=None):
    if not action or not action.get("terminalClassCorroborated") or action.get("reason"):
        return None
    path = action.get("fromDecision", {})
    close = path.get("endQuotes", {}).get(security, {})
    if (path.get("status") != "filled" or path["entry"]["session"] != "2020-06-30"
            or close.get("session") != through or not close.get("source") or not close.get("close", 0) > 0):
        return None
    splits = {}
    observed_through = min(through, end or through)
    for event in path["actions"]:
        day = event["session"]
        if not start < day <= observed_through:
            continue
        if event["securityId"] != security:
            return None
        if event["type"] == "dividend":
            continue
        if event["type"] != "split" or not event["source"] or not event["newPerOld"] > 0 or day in splits:
            return None
        splits[day] = event["newPerOld"]
    return splits


def price(row, start, end, rules, market, funds, actions, charts, leads, delistings, new_splits, *,
          screened_from_formation=False):
    ticker, sid = row["ticker"], row["securityId"]
    if row["issuerId"] in delistings:
        return None, "tail-sec-form25", {}
    if leads.get(ticker):
        return None, "tail-nasdaq-action-lead", {}
    first, second = (table.get(sid) for table in funds)
    if first is None or first != second:
        return None, "missing-or-conflicting-terminal-share-class-marks", {}
    splits = {} if screened_from_formation else archive_splits(actions.get(sid), sid, start, rules["actionArchiveThrough"], end)
    if splits is None:
        return None, "unresolved-original-class-history-through-june-2025", {}
    splits.update({day: ratio for day, ratio in new_splits.get(ticker, {}).items() if day <= end})
    if "failures" in charts[ticker]:
        return None, "daily-record-unavailable", {}
    return marked_price(market / f"{ticker}.json", start, end, row["formationClose"], float(first), splits,
                        rules["maximumFormationPriceDisagreement"])


def chart_splits(path):
    closes, change_days = INTERIM["CHART"]["chart_data"](path)
    result, = READ(path)["chart"]["result"]
    events = result.get("events", {}).get("splits", {}).values()
    reported = {datetime.fromtimestamp(event["date"], ZONE).date().isoformat():
                event["numerator"] / event["denominator"] for event in events}
    return closes, change_days, reported


def marked_price(path, start, end, formation_price, fund_close, splits, max_disagreement):
    closes, change_days, reported = chart_splits(path)
    if set(day for day in change_days if start < day <= end) != splits.keys() or any(
            reported.get(day) != ratio for day, ratio in splits.items()):
        return None, "unreconciled-daily-share-change", {}
    if not closes.get(start) or not closes.get(end):
        return None, "missing-registered-session", {}
    terminal = fund_close * math.prod(splits.values())
    implied = terminal * closes[start] / closes[end]
    proof = {"fundClose": fund_close, "confirmedSplits": splits, "impliedFormationClose": implied}
    if abs(implied - formation_price) > max_disagreement:
        return None, "formation-ratio-disagreement", proof
    return terminal, "priced", proof


def resolve_delistings(market, notices, forms, transfers, sources, *, classify_debt_titles=False):
    unresolved, reviewed = {}, {}
    for issuer, urls in sorted(notices.items()):
        for url in sorted(urls):
            pin = forms.get(url)
            if not pin:
                unresolved.setdefault(issuer, []).append(url)
                continue
            name = url.rsplit("/", 1)[-1]
            content = checked(market / name, pin)
            raw = content.decode("latin-1")
            sources[name] = {"url": url, "sha256": pin}
            titles = re.findall(r"<descriptionClassSecurity>([^<]+)</descriptionClassSecurity>", raw)
            debt = r"(?:Guarantor of the )?[0-9.]+% (?:Senior )?Notes due [0-9]{4}"
            transfer = transfers.get(url)
            if len(titles) == 1 and re.fullmatch(debt, titles[0]):
                reviewed[url] = {"reason": "debt-security", "security": titles[0]}
            elif classify_debt_titles and (notice := SEC["FORM25"]["classify"](content, issuer))["class"] == "debt":
                reviewed[url] = {"reason": "debt-security", "security": "; ".join(notice["titles"])}
            elif transfer:
                confirmation = market / transfer["file"]
                checked(confirmation, transfer["sha256"])
                INTERIM["verify_notice"](confirmation, *transfer["filingTerms"])
                sources[confirmation.name] = {"url": transfer["url"], "sha256": transfer["sha256"]}
                reviewed[url] = {"reason": "same-common-stock-exchange-transfer", "registration": transfer["url"]}
            else:
                unresolved.setdefault(issuer, []).append(url)
    return unresolved, reviewed


def capture(forecast, original, market, rules):
    old = READ(ADDITIONAL["REGISTRATION"])
    old_sources = READ(RESEARCH / "fair-value-additional-five-year-score.json")["sources"]
    charts = json.loads(checked(market / "charts.json", rules["chartManifestSha256"]))
    forms = json.loads(checked(market / "form-25.json", rules["form25ManifestSha256"]))
    actions = json.loads(gzip.decompress(checked(original / "actions", rules["actionHistorySha256"])))["rows"]
    by_security = {row["securityId"]: row for row in actions}
    assert len(by_security) == len(actions)
    selected = {
        row["ticker"] for start in rules["originalForecasts"] for row in forecast["cohorts"][start]
        if row["weight"] >= rules["minimumMarketCap"] and row["eligibleBeforeHealthScreen"]
    }
    if selected != charts.keys():
        raise ValueError("Chart manifest must include the entire frozen eligible roster")
    sources = {}
    for ticker, item in charts.items():
        if "sha256" in item:
            checked(market / f"{ticker}.json", item["sha256"])
        sources[f"{ticker}.json"] = item
    notice = "NFLX-2025.htm"
    checked(market / notice, old_sources[notice]["sha256"])
    day, ratio, _, *terms = ADDITIONAL["SPLITS"]["NFLX"][0]
    INTERIM["verify_notice"](market / notice, *terms)
    sources[notice] = old_sources[notice]
    new_splits = {"NFLX": {day: ratio}}
    headlines = {}
    for year in (2025, 2026):
        file = f"nasdaq-{year}.html"
        raw = checked(market / file, rules["nasdaqArchives"][file])
        headlines.update(NASDAQ["alert_index"](raw, year))
        sources[file] = {"sha256": HASH(raw), "url": f"{NASDAQ['ARCHIVE_URL']}&publish_year={year}"}
    windows, details = [], {}
    for start, spec in rules["originalForecasts"].items():
        archived = json.loads(checked(original / spec["file"], spec["sha256"]))
        cohort = {row["securityId"]: row for row in forecast["cohorts"][start]}
        assert archived["formation"][:10] == start and len(cohort) == len(archived["roster"])
        terminal = old["starts"][start]
        end = terminal["terminal"]
        funds = []
        for name, cfg in terminal["funds"].items():
            checked(market / name, old_sources[name]["sha256"])
            funds.append(INTERIM["FUND_MARKS"](market / name, end, cfg["cik"]))
            sources[name] = old_sources[name]
        first_day = (date.fromisoformat(rules["actionArchiveThrough"]) + timedelta(days=1)).isoformat()
        last_alert = (date.fromisoformat(end) + timedelta(days=rules["postEndpointNasdaqHeadlineLookaheadDays"])).isoformat()
        leads = defaultdict(list)
        for key, (published, title) in headlines.items():
            if not first_day <= published <= last_alert:
                continue
            for symbol in (set(NASDAQ["headline_symbols"](title)) & selected):
                if symbol == "NFLX" and "stock split" in title.lower() and "2025-10-30" <= published <= "2025-11-17":
                    continue
                leads[symbol].append({"id": key, "published": published, "title": title})
        active_issuers = {row["issuerId"] for row in cohort.values()
                          if row["weight"] >= rules["minimumMarketCap"] and row["eligibleBeforeHealthScreen"]}
        notices, sec_sources = SEC["delisting_notices"](
            market, first_day, end, active_issuers)
        assert all(item["sha256"] == rules["secIndexes"][name] for name, item in sec_sources.items())
        sources.update(sec_sources)
        delistings, reviewed = resolve_delistings(market, notices, forms, rules["exchangeTransfers"], sources)
        base, = [variant["estimates"] for variant in archived["variants"]
                 if variant["growthOffsetPp"] == variant["marginOffsetPp"] == 0]
        observations, decisions = [], []
        for original_row, incumbent, candidate in zip(archived["roster"], base, archived["marketAnchoredEstimates"], strict=True):
            row = cohort[original_row["securityId"]]
            ticker, sid = row["ticker"], row["securityId"]
            assert (row["issuerId"], ticker, row["price"], row["weight"]) == tuple(
                original_row[k] for k in ("issuerId", "ticker", "formationClose", "marketCap"))
            terminal_price = None
            if row["weight"] >= rules["minimumMarketCap"] and row["eligibleBeforeHealthScreen"]:
                terminal_price, status, proof = price(original_row, start, end, rules, market, funds, by_security,
                                                      charts, leads, delistings, new_splits)
                decisions.append({"ticker": ticker, "securityId": sid, "marketCap": row["weight"],
                                  "healthy": row["eligible"], "status": status, "actual": terminal_price} | proof)
            observations.append(original_row | {"observed": {"5": terminal_price},
                                                 "incumbent": {"5": incumbent[1]}, "candidate": {"5": candidate[1]}})
        details[start] = {"eligible": len(decisions), "statuses": dict(Counter(r["status"] for r in decisions)),
                          "nasdaqLeads": {s: alerts for s, alerts in sorted(leads.items())
                                          if s in {r["ticker"] for r in decisions}},
                          "unresolvedForm25Leads": delistings, "reviewedForm25Notices": reviewed,
                          "decisions": decisions}
        windows.append({"formation": start, "through": end, "horizon": 5, "priceEvidence": rules["priceEvidence"],
                        "observations": observations})
    return {"registrationSha256": HASH(REGISTER.read_bytes()), "sources": sources, "details": details, "windows": windows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("forecast", "original", "market", "index", "prices", "score"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    rules = READ(REGISTER)
    checked(args.index, rules["indexSha256"])
    forecast = json.loads(checked(args.forecast, rules["forecastSha256"]))
    packet = capture(forecast, args.original, args.market, rules)
    write(args.prices, packet)
    result = BROAD["score"](args.forecast, rules["forecastSha256"], args.prices,
                            HASH(args.prices.read_bytes()), args.index)
    write(args.score, result | {"extensionRegistrationSha256": packet["registrationSha256"],
                                "priceChecks": packet["details"]})


def write(path, value):
    path.write_text(json.dumps(value, indent=2, sort_keys=True, allow_nan=False) + "\n")


if __name__ == "__main__":
    main()
