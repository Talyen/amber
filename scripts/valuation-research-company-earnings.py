"""Capture and compare the filed earnings behind qualified company prices."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import runpy
from statistics import median
from tempfile import TemporaryDirectory
from urllib.error import URLError

HERE = Path(__file__).resolve().parent
DURABLE = runpy.run_path(str(HERE / "valuation-research-durable-earnings.py"))
STYLE = runpy.run_path(str(HERE / "valuation-research-broad-adaptive-style.py"))
DRIVERS, ECON, RESEARCH, READ, HASH, checked = (
    DURABLE[key] for key in ("DRIVERS", "ECON", "RESEARCH", "READ", "HASH", "checked"))
REGISTER = RESEARCH / "fair-value-company-earnings-registration.json"
RECEIPT = RESEARCH / "fair-value-company-earnings-receipt.json"
MANIFEST = "earnings-sources.json"
PRIMARY = "growthAtReasonablePrice"


def registered_rules(registration):
    rules = READ(registration)
    for name, digest in rules["inputs"].items():
        assert HASH((RESEARCH / name).read_bytes()) == digest, name
    return rules


def plan(formation):
    if formation in READ(REGISTER)["cohorts"]:
        registration, retained = REGISTER, RECEIPT
    else:
        assert datetime.fromisoformat(formation).date().isoformat() == formation
        registration = RESEARCH / f"fair-value-company-earnings-{formation}-registration.json"
        retained = RESEARCH / f"fair-value-company-earnings-{formation}-receipt.json"
    receipt = READ(retained)
    assert receipt["registrationSha256"] == HASH(registration.read_bytes())
    return registered_rules(registration), receipt


def freeze_standalone(path, fact_folder, registration=REGISTER):
    rules = registered_rules(registration)
    formation = READ(path)["formation"]
    spec = rules["cohorts"][formation]
    original = READ(RESEARCH / f"fair-value-{spec['forecastReceipt']}.json")
    pinned = original["objects"]["forecast.json"]
    book = checked(path, pinned)
    filing = original.get("styleRegistrationFile", "fair-value-broad-december-2023-styles-registration.json")
    assert Path(filing).name == filing
    style_rules = checked(RESEARCH / filing, original["styleRegistrationSha256"])
    facts = STYLE["read_facts"](fact_folder, style_rules["sourceFiles"])
    rules = READ(DURABLE["REGISTER"])
    economics = READ(ECON["REGISTER"])
    day = book["formation"]
    bases = {row["securityId"]: basis for row in book["rows"] if row.get("forecasts")
             and (basis := DURABLE["operating_basis"](row)) is not None}
    peer_multiple = median(value["multiple"] for value in bases.values())
    peer_growth = median(value["opGrowth"] for value in bases.values())
    rows = {}
    for row in book["rows"]:
        if not row["eligible"]:
            continue
        cik, sid = row["issuerId"], row["securityId"]
        annual = ECON["annual_history"](facts[cik], day, rules["annualHistoryYears"], verified_debt=True)
        assert all(record["filed"] < day for record in annual)
        values = DURABLE["forecast_company"](row, annual, bases[sid], peer_multiple, peer_growth, rules, economics)
        rows[sid] = {key: row[key] for key in ("issuerId", "securityId", "price", "weight")} | values
    return {"registrationSha256": HASH(registration.read_bytes()),
            "cohorts": {day: {"sourceForecastSha256": pinned, "rows": rows}}}


def evidence_identity(formation, terminal, horizon, freeze):
    return {"formation": formation, "terminal": terminal, "horizon": horizon,
            "formationRegistrationSha256": freeze["registrationSha256"]}


def attachment(cik):
    assert len(cik) == 10 and cik.isascii() and cik.isdigit()
    return f"company-earnings-{cik}.json", f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json"


def write(path, raw):
    with TemporaryDirectory(prefix=".company-facts-", dir=path.parent) as folder:
        working = Path(folder) / path.name
        working.write_bytes(raw)
        working.replace(path)


def read_attachment(market, cik, evidence):
    name, url = attachment(cik)
    assert evidence["url"] == url
    company = checked(market / name, evidence["sha256"])
    assert str(company["cik"]).zfill(10) == cik
    return company["facts"]["us-gaap"]


def capture(market, forecast, registration, freeze_path, ledger, horizon, rehearsal):
    scorer = runpy.run_path(str(HERE / "valuation-research-broad-december-2021-score.py"))
    reg, freeze = READ(registration), READ(freeze_path)
    rules, diagnostic = plan(reg["formation"])
    assert registration.name in rules["inputs"]
    assert HASH(registration.read_bytes()) == freeze["registrationSha256"] == rules["inputs"][registration.name]
    spec = scorer["outcome_spec"](reg, freeze["registrationSha256"], horizon, rehearsal)
    primary_close = datetime.fromisoformat(reg["terminalCloseUtc"])
    assert datetime.fromisoformat(diagnostic["frozenAtUtc"]) < primary_close
    close = datetime.fromisoformat(spec["close"] + "T16:00:00").replace(tzinfo=scorer["FIVE"]["ZONE"])
    if datetime.now(timezone.utc) <= close:
        raise ValueError(f"The registered outcome close is {close.isoformat()}.")
    formation, terminal = reg["formation"], spec["close"]
    scorer["check_custody"](ledger, formation, terminal)
    book = checked(forecast, freeze["objects"]["forecast.json"])
    assert book["registrationSha256"] == freeze["registrationSha256"] and book["formation"] == formation
    issuers = sorted({row["issuerId"] for row in scorer["eligible_rows"](book, reg) if row["eligible"]})
    market.mkdir(parents=True, exist_ok=True)
    path = market / MANIFEST
    identity = evidence_identity(formation, terminal, horizon, freeze)
    packet = READ(path) if path.exists() else identity | {"sources": {}}
    assert all(packet[key] == value for key, value in identity.items())
    pinned = packet["sources"]
    assert pinned.keys() <= set(issuers)
    for cik, evidence in pinned.items():
        read_attachment(market, cik, evidence)

    def save():
        write(path, (json.dumps(packet, indent=2, sort_keys=True) + "\n").encode())

    if not path.exists():
        save()
    api = runpy.run_path(str(HERE / "valuation-research-company-public-packet.py"))["PublicSources"]()

    def get(cik):
        name, url = attachment(cik)
        try:
            raw, data = api.get(url, True)
            assert str(data["cik"]).zfill(10) == cik and "us-gaap" in data["facts"]
        except (URLError, TimeoutError, ValueError, KeyError, AssertionError) as error:
            return cik, type(error).__name__, None, None
        return cik, name, url, raw

    pending = {}
    with ThreadPoolExecutor(max_workers=4) as workers:
        for cik, name, url, raw in workers.map(get, [cik for cik in issuers if cik not in pinned]):
            if raw is None:
                pending[cik] = name
                continue
            target = market / name
            if target.exists():
                assert HASH(target.read_bytes()) == HASH(raw), target
            else:
                write(target, raw)
            pinned[cik] = {"url": url, "sha256": HASH(raw)}
            save()
    return identity | {"expected": len(issuers), "captured": len(pinned), "pending": pending}


def checked_forecasts(folder, formation, horizon, freeze, rows):
    rules, receipt = plan(formation)
    spec = rules["cohorts"][formation]
    eps_receipt = READ(RESEARCH / f"fair-value-{spec['epsReceipt']}.json")
    eps_hash = eps_receipt["objects"][spec["epsObject"]]
    eps = checked(folder / "earnings-forecasts.json", eps_hash)
    assert eps_receipt["registrationSha256"] == eps["registrationSha256"]
    entry = eps["cohorts"][formation]
    original = freeze["objects"]["forecast.json"]
    assert entry["sourceForecastSha256"] == original
    assert entry["rows"].keys() == {row["securityId"] for row in rows}
    for row in rows:
        frozen = entry["rows"][row["securityId"]]
        assert all(row[key] == frozen[key] for key in ("issuerId", "price", "weight"))
        p = frozen["horizons"][str(horizon)]
        assert math.isclose(p["operatingEps"][PRIMARY] * frozen["exitMultiple"],
                            row["forecasts"][str(horizon)][PRIMARY], rel_tol=1e-12)
    return rules, receipt, entry["rows"], eps_hash


def comparison(row, forecast, actual, horizon):
    period = forecast["horizons"][str(horizon)]
    estimates = period["operatingEps"]
    growth = actual["smoothedFixedPathDiagnosticsPct"]["earningsPerShareSurprise"] / 100 + math.log1p(.10)
    actual_eps = forecast["startingOperatingEps"] * math.exp(growth * horizon)
    actual_price = actual["terminalPrice"]
    actual_multiple = actual_price / actual_eps
    eps_errors = {name: 100 * math.log(value / actual_eps) / horizon for name, value in estimates.items()}
    multiple_error = 100 * math.log(forecast["exitMultiple"] / actual_multiple) / horizon
    original_price = row["forecasts"][str(horizon)][PRIMARY]
    assert math.isclose(eps_errors[PRIMARY] + multiple_error, 100 * math.log(original_price / actual_price) / horizon,
                        abs_tol=1e-10)
    price_tests = {PRIMARY: original_price, "actualEarningsOnly": actual_eps * forecast["exitMultiple"],
                   "actualMultipleOnly": estimates[PRIMARY] * actual_multiple}
    return {"actualOperatingEps": actual_eps, "forecastOperatingEps": estimates,
            "actualMultiple": actual_multiple, "forecastMultiple": forecast["exitMultiple"],
            "startingFiling": actual["initialFiling"], "outcomeFiling": actual["terminalFiling"],
            "splitFactor": actual["splitFactor"], "actualPrice": actual_price, "growthPriceEstimate": original_price,
            "priceErrorsPp": {name: 100 * (estimate - actual_price) / row["price"] for name, estimate in price_tests.items()},
            "operatingEpsAnnualLogErrorsPp": eps_errors,
            "growthPriceAnnualLogErrorComponentsPp": {"earnings": eps_errors[PRIMARY], "multiple": multiple_error}}


def summarize(rows, minimum):
    group = [row for row in rows if row["weight"] >= minimum]
    matched = [row for row in group if "actualOperatingEps" in row]
    weight = sum(row["weight"] for row in matched)
    total = sum(row["weight"] for row in group)

    def scores(sample):
        if not sample:
            return {}
        denominator = sum(row["weight"] for row in sample)
        return {field: {
            key: {"weightedMean": sum(row["weight"] * row[field][key] for row in sample) / denominator,
                  "weightedMeanAbsolute": sum(row["weight"] * abs(row[field][key]) for row in sample) / denominator}
            for key in sample[0][field]
        } for field in ("priceErrorsPp", "operatingEpsAnnualLogErrorsPp", "growthPriceAnnualLogErrorComponentsPp")}

    largest = max(matched, key=lambda row: row["weight"], default=None)
    return {"eligible": len(group), "matched": len(matched), "matchedCapitalShare": weight / total if total else None,
            "withheld": dict(Counter(row["reason"] for row in group if "reason" in row)),
            "largestMatchedIssuer": largest["ticker"] if largest else None, "scores": scores(matched),
            "scoresWithoutLargestIssuer": scores([row for row in matched if row is not largest])}


def report(folder, market, market_manifest, rows, cases, reg, freeze, horizon, terminal):
    formation = reg["formation"]
    rows = [row for row in rows if row["eligible"]]
    rules, receipt, forecasts, digest = checked_forecasts(folder, formation, horizon, freeze, rows)
    assert datetime.fromisoformat(receipt["frozenAtUtc"]) < datetime.fromisoformat(reg["terminalCloseUtc"])
    packet_path = market / MANIFEST
    packet = READ(packet_path)
    identity = evidence_identity(formation, terminal, horizon, freeze)
    assert all(packet[key] == value for key, value in identity.items())
    assert packet["sources"].keys() <= {row["issuerId"] for row in rows}
    financials = checked(folder / "financials.json", freeze["objects"]["financials.json"])
    filings = {row["securityId"]: row["filing"] for row in financials["inputRows"][formation]}
    closes = {row["securityId"]: row for row in cases}
    cases = []
    for row in rows:
        sid, cik = row["securityId"], row["issuerId"]
        close, start = closes[sid], filings[sid]
        assert start["accession"] == row["basis"]["accession"] and start["cik"] == cik
        item = {"securityId": sid, "issuerId": cik, "ticker": close["ticker"], "weight": row["weight"]}
        if close["status"] != "priced" or not (close["observedPrice"] or 0) > 0:
            result = "price-" + close["status"]
        elif cik not in packet["sources"]:
            result = "missing-endpoint-companyfacts"
        else:
            facts = read_attachment(market, cik, packet["sources"][cik])
            source = market_manifest["sources"][close["ticker"] + ".json"]
            actual = DRIVERS["match_company"](row, start, facts, close, market, source, formation, terminal, horizon)
            if isinstance(actual, str):
                result = actual
            elif actual["smoothedFixedPathDiagnosticsPct"] is None:
                result = "nonpositive-comparative-earnings"
            else:
                result = comparison(row, forecasts[sid], actual, horizon)
        cases.append(item | ({"reason": result} if isinstance(result, str) else result))
    return {"registrationSha256": receipt["registrationSha256"], "earningsForecastSha256": digest,
            "sourceManifestSha256": HASH(packet_path.read_bytes()), "cases": cases,
            "capitalizationCuts": {str(minimum): summarize(cases, minimum) for minimum in rules["capitalizationCutsUsd"]}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    collect = actions.add_parser("capture")
    for name in ("market", "forecast", "registration", "freeze_path", "ledger"):
        collect.add_argument(name, type=Path)
    collect.add_argument("horizon", type=int)
    collect.add_argument("--rehearsal", type=Path)
    before = actions.add_parser("freeze-standalone", aliases=["freeze-three-year"])
    before.add_argument("path", type=Path)
    before.add_argument("fact_folder", type=Path)
    before.add_argument("--registration", type=Path, default=REGISTER)
    args = vars(parser.parse_args())
    action = args.pop("action")
    result = (capture if action == "capture" else freeze_standalone)(**args)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
