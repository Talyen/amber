"""Screen archived public Nasdaq alerts against the frozen June 2020 ranking."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime
from hashlib import sha256
from html import unescape
import json
from math import fsum
from pathlib import Path
import re
from urllib.request import Request, urlopen


RESEARCH = Path(__file__).resolve().parents[1] / "research" / "valuation"
ARCHIVE_URL = "https://www.nasdaqtrader.com/Trader.aspx?cat_id=105&id=archiveheadlines"
ARCHIVE_RPC_URL = "https://www.nasdaqtrader.com/RPCHandler.axd"
ALERT_URL = "https://www.nasdaqtrader.com/TraderNews.aspx?id="
SCOPE = "historical-ranking-2020q2"


def read_json(path):
    raw = path.read_bytes()
    return json.loads(raw), sha256(raw).hexdigest()


def text(html):
    return " ".join(unescape(re.sub(r"<[^>]+>", " ", html)).split())


def alert_index(raw, year):
    index = {}
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", raw.decode(), re.I | re.S):
        alert = re.search(r'href="https?://www\.nasdaqtrader\.com/TraderNews\.aspx\?id=(ECA\d{4}-)\s*(\d+)"', row)
        if not alert:
            continue
        key = alert[1] + alert[2]
        cells = [text(cell) for cell in re.findall(r"<td\b[^>]*>(.*?)</td>", row, re.I | re.S)]
        published = datetime.strptime(cells[0], "%b %d, %Y").date().isoformat()
        if not key.startswith(f"ECA{year}-") or not published.startswith(f"{year}-") or key in index:
            raise ValueError(f"Unexpected or duplicate headline in {year}: {key}")
        index[key] = published, cells[-1]
    if not index:
        raise ValueError(f"Empty Nasdaq alert archive for {year}")
    return index


def collect_alert_index(year):
    # The public archive page loads the headline table through its news widget.
    request = Request(ARCHIVE_RPC_URL, data=json.dumps({
        "id": 1, "method": "BL_NewsListing.GetArchiveHeadlinesPageData",
        "params": json.dumps(["105", str(year), 0]), "version": "1.1",
    }).encode(), headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0",
                          "Referer": f"{ARCHIVE_URL}&publish_year={year}"})
    with urlopen(request, timeout=18) as response:
        raw = response.read(2 * 1024 * 1024 + 1)
    if len(raw) > 2 * 1024 * 1024:
        raise ValueError(f"Unexpected Nasdaq headline response size for {year}.")
    result = json.loads(raw).get("result")
    if not isinstance(result, str):
        raise ValueError(f"The public Nasdaq archive did not return the {year} headline table.")
    headlines = result.encode()
    alert_index(headlines, year)
    return headlines


def headline_symbols(title):
    for group in re.findall(r"\(([^()]+)\)", title):
        for value in re.split(r"\s*(?:[,/&]|\band\b)\s*", group):
            yield re.sub(r"^(?:NASDAQ|NYSE|OTC):\s*", "", value).strip()


def notice_fields(raw):
    fields = defaultdict(list)
    for label, value in re.findall(r"<th\b[^>]*>(.*?)</th>\s*<td\b[^>]*>(.*?)</td>", raw.decode(), re.I | re.S):
        fields[text(label).lower().rstrip(":#")].append(text(value))
    return fields


def matched_headlines(alerts, securities, first, last):
    index_sources, matched, holdings = {}, defaultdict(set), defaultdict(list)
    for row in securities:
        holdings[row["ticker"]].append(row["securityId"])
    in_window = 0
    for year in range(int(first[:4]), int(last[:4]) + 1):
        raw = (alerts / f"{year}.html").read_bytes()
        index = alert_index(raw, year)
        index_sources[year] = {"url": f"{ARCHIVE_URL}&publish_year={year}", "sha256": sha256(raw).hexdigest(), "headlines": len(index)}
        for key, (published, title) in index.items():
            if first <= published <= last:
                in_window += 1
                for symbol in set(headline_symbols(title)):
                    for security in holdings.get(symbol, []):
                        matched[security].add(key)
    return matched, index_sources, in_window


def screen(root):
    study = root / SCOPE
    alerts = study / "nasdaq-action-headlines"
    formation, formation_sha = read_json(study / "formation.json")
    coverage, coverage_sha = read_json(study / "private-market-positions.json")
    replay, replay_sha = read_json(RESEARCH / f"{SCOPE}-terminal-fund-replay.json")
    if formation_sha != coverage["formationSha256"] or formation_sha != replay["formationSha256"]:
        raise ValueError("The source archives do not use the same ranking freeze")
    observed = set()
    by_id = {row["securityId"]: row for row in formation["securities"]}
    for name in ("continuing-position-evidence", "chart-no-cash-evidence", "differential-cash-evidence", "terminal-fund-payoffs"):
        evidence, _ = read_json(study / f"{name}.json")
        if evidence["formationSha256"] != formation_sha:
            raise ValueError(f"The payoff evidence uses a different ranking freeze: {name}")
        observed.update(row["securityId"] for row in evidence["rows"] if name == "differential-cash-evidence" or
                        row["status"] == "corroborated-no-cash-continuation")
    observed_by_size = Counter(by_id[security]["size"] for security in observed)
    if any(observed_by_size[size] != replay["observedBySize"][size]["observed"] for size in ("mid", "small")):
        raise ValueError("The archived mid- and small-cap payoffs disagree with the frozen score")

    first = formation["policy"]["decisionAt"][:7] + "-01"
    last = formation["policy"]["portfolioExitAt"][:10]
    matched, index_sources, in_window = matched_headlines(alerts, formation["securities"], first, last)

    comparisons, priority = {}, set()
    for size in ("mid", "small"):
        cash_name = f"neutral-{size}-normalized-cash-yield"
        cash = {row["securityId"]: row["weight"] for row in formation["portfolios"][cash_name]["intended"]}
        for strategy in ("fair-value-gap", "shareholder-irr"):
            model_name = f"neutral-{size}-{strategy}"
            model = {row["securityId"]: row["weight"] for row in formation["portfolios"][model_name]["intended"]}
            leads = ((cash.keys() | model.keys()) & matched.keys()) - observed
            lead_weights = {sid: cash.get(sid, 0) - model.get(sid, 0) for sid in sorted(leads)
                            if cash.get(sid, 0) != model.get(sid, 0)}
            priority.update(lead_weights)
            comparisons[f"{cash_name}-versus-{model_name}"] = {"differentialWeights": lead_weights,
                "absoluteDifferentialWeight": fsum(abs(weight) for weight in lead_weights.values())}

    priority_notices = {}
    for security in sorted(priority):
        expected = re.fullmatch(r"ISIN:US([A-Z0-9]{9})\d", security)
        notices = []
        for key in sorted(matched[security]):
            raw = (alerts / f"{key}.html").read_bytes()
            fields = notice_fields(raw)
            cusips = set(fields["cusip"])
            notices.append({"url": ALERT_URL + key, "sha256": sha256(raw).hexdigest(),
                "cusips": sorted(cusips), "matchesFrozenClass": bool(expected and expected[1] in cusips),
                "lastTradingDates": fields["last trading date"], "mergerConsideration": fields["merger consideration"]})
        priority_notices[security] = {"ticker": by_id[security]["ticker"], "notices": notices}
    matched_terms = {security for security, item in priority_notices.items() if any(
        notice["matchesFrozenClass"] and notice["mergerConsideration"] for notice in item["notices"])}
    for comparison in comparisons.values():
        comparison["exactClassMergerTermsAbsoluteDifferentialWeight"] = fsum(
            abs(weight) for security, weight in comparison["differentialWeights"].items() if security in matched_terms)
    return {"schemaVersion": 1, "formationSha256": formation_sha, "coverageSha256": coverage_sha, "latestReplaySha256": replay_sha,
        "publicationWindow": {"first": first, "last": last}, "indexes": index_sources, "withinWindow": in_window,
        "matchedHoldingsBySize": dict(Counter(by_id[security]["size"] for security in sorted(matched))),
        "matchedHoldingsWithPotentialSecCommonExit": sum(row["secPotentialCommonShareExit"] for row in coverage["positions"] if row["securityId"] in matched),
        "priorityNotices": priority_notices, "comparisons": comparisons,
        "interpretation": "A headline match is a discovery lead. Review the issue and its role in the action. Exchange terms support identity and legal consideration. Complete payoffs also need verified entry, other holding-period actions, and any reinvestment evidence."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    print(json.dumps(screen(args.archive), indent=2, sort_keys=True))
