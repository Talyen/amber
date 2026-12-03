"""Rebuild the registered five-year formation and freeze its earnings forecasts."""

import argparse
import json
import runpy
import subprocess
import xml.etree.ElementTree as XML
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
RESEARCH = ROOT / "research" / "valuation"
REGISTRY = RESEARCH / "fair-value-september-2021-five-year-registration.json"
POWER = runpy.run_path(str(ROOT / "scripts/valuation-research-earnings-power.py"))
EXPANSION = runpy.run_path(str(ROOT / "scripts/valuation-research-earnings-expansion-screen.py"))
FUND_MARKS = runpy.run_path(str(ROOT / "scripts/valuation-research-cta-price-screen.py"))["fund_marks"]
READ, HASH = POWER["parse"], POWER["digest"]
TICKERS = {
    "0000320193": "AAPL", "0000789019": "MSFT", "0001018724": "AMZN", "0001326801": "META",
    "0001652044": "GOOGL", "0001318605": "TSLA", "0001045810": "NVDA", "0001067983": "BRK-B",
    "0000019617": "JPM", "0000200406": "JNJ", "0001403161": "V", "0000731766": "UNH",
    "0000354950": "HD", "0000080424": "PG", "0000070858": "BAC", "0001744489": "DIS",
    "0001633917": "PYPL", "0001141391": "MA", "0000796343": "ADBE", "0001065280": "NFLX",
    "0001108524": "CRM", "0001166691": "CMCSA", "0000034088": "XOM", "0000078003": "PFE",
    "0000858877": "CSCO", "0000097745": "TMO", "0000732712": "VZ", "0000050863": "INTC",
    "0000001800": "ABT",
}
FINANCE = ("FinancingReceivableRecordedInvestmentNet", "FinancingReceivableRecordedInvestmentNetCurrent",
           "FinancingReceivableRecordedInvestmentNetNoncurrent", "FinanceReceivablesNetCurrent",
           "FundsHeldForClients", "CustomerFunds", "FundsPayableToCustomers")


def route_companies(companies):
    command = '''
import { readFileSync } from "node:fs";
import { classifyDatedValuationBusiness } from "./src/lib/valuation-business.ts";
const cases = JSON.parse(readFileSync(0, "utf8"));
console.log(JSON.stringify(cases.map(classifyDatedValuationBusiness)));
'''
    raw = subprocess.check_output(["node", "--disable-warning", "MODULE_TYPELESS_PACKAGE_JSON",
                                   "--input-type=module", "-e", command], cwd=ROOT,
                                  input=json.dumps(companies), text=True)
    return json.loads(raw)


def iso_date(value):
    return date(int(value[:4]), int(value[4:6]), int(value[6:])).isoformat()


def fiscal_end(source_dir, cik, accession):
    catalog = source_dir / "filings" / (cik + ".json")
    if catalog.exists():
        row = READ(catalog)["selected"]
        assert row["accessionNumber"] == accession
        return row["reportDate"], HASH(catalog.read_bytes())
    path = catalog.with_suffix(".xml")
    root = XML.parse(path)
    assert root.findtext("{*}EntityCentralIndexKey") == cik
    return root.findtext("{*}DocumentPeriodEndDate"), HASH(path.read_bytes())


def qualify(candidate, original, source, formation, source_dir):
    assert original["cik"].zfill(10) == source["cik"] == candidate["issuerId"]
    timezone = ZoneInfo("America/New_York")
    accepted = datetime.strptime(original["accepted"], "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=timezone)
    filed = iso_date(original["filed"])
    assert accepted <= datetime.fromisoformat(formation + "T16:00:00").replace(tzinfo=timezone) and filed <= formation
    period, source_sha = fiscal_end(source_dir, candidate["issuerId"], original["adsh"])
    assert abs((date.fromisoformat(period) - date.fromisoformat(iso_date(original["period"]))).days) <= 15
    filing = {"accession": original["adsh"], "form": original["form"], "periodEnd": period, "exactPeriodSourceSha256": source_sha,
              "filed": filed, "acceptedAt": accepted.isoformat()}
    by_tag = source["facts"]
    assert all(x["accn"] == filing["accession"] for rows in by_tag.values() for x in rows)
    available = {tag: [fact for fact in facts if fact["filed"] in {filed, accepted.date().isoformat()}]
                 for tag, facts in by_tag.items()}

    def instant(tag):
        values = {f["val"] for f in available.get(tag, []) if not f.get("start") and f["end"] == filing["periodEnd"]}
        return next(iter(values)) if len(values) == 1 else 0

    asset = instant("Assets")
    financing = sorted(((instant(tag), tag) for tag in FINANCE), reverse=True)[0]
    business = {"sic": int(original["sic"]), "businessFacts": {}}
    if asset > 0 and 0 < financing[0] <= asset:
        business["businessFacts"]["financingExposure"] = {
            "accession": filing["accession"], "filedAt": filed, "periodEnd": filing["periodEnd"],
            "tags": [financing[1]], "assetShare": financing[0] / asset,
        }

    earnings_data = {k: v for k, v in by_tag.items() if k.startswith(("Revenue", "SalesRevenue", "RegulatedAndUnregulatedOperatingRevenue", "OperatingRevenue"))
                     or k == "OperatingIncomeLoss"}
    comparable = POWER["comparable_facts"]({"facts": earnings_data}, filing, formation)
    def current(tags):
        low, high = (70, 110) if filing["form"].removesuffix("/A") == "10-Q" else (330, 400)
        for name in tags:
            values = {fact["val"] for fact in available.get(name, []) if fact.get("start") and fact["end"] == period
                      and low <= (date.fromisoformat(period) - date.fromisoformat(fact["start"])).days <= high}
            if len(values) == 1:
                return next(iter(values))
        return None

    revenue = current(tag for tag in earnings_data if tag != "OperatingIncomeLoss")
    net = current(("NetIncomeLoss", "ProfitLoss", "NetIncomeLossAvailableToCommonStockholdersBasic"))
    operating_income = current(("OperatingIncomeLoss",))
    return filing, comparable, revenue, net, operating_income, business



def freeze(source_dir, registry=REGISTRY):
    registration = READ(registry)
    formation = registration["formation"]
    files = {name: (item["file"], item["filer"]) for name, item in registration["sources"].items() if
             isinstance(item, dict) and "file" in item}
    if not files:
        files = {"SPY": ("spy.xml", "0000884394"), "IVV": ("ivv.xml", "0001100663")}
    assert len(files) == 2
    marks = []
    for fund, (name, filer) in files.items():
        path = source_dir / name
        assert HASH(path.read_bytes()) == registration["sources"][fund]["sha256"]
        marks.append(FUND_MARKS(path, formation, filer))
    screen_path = RESEARCH / "fair-value-earnings-expansion-screen.json"
    assert HASH(screen_path.read_bytes()) == registration["modelScreenSha256"]
    screen = READ(screen_path)
    model = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    filings_path = source_dir / "dated-filings.json"
    filings = READ(filings_path)
    issuers = defaultdict(list)
    for row in registration["candidates"]:
        security = row["securityId"]
        assert all(float(table[security]) == row["formationClose"] for table in marks)
        issuers[row["issuerId"]].append(row)
    tickers = registration.get("tickers", TICKERS)
    assert set(issuers) == set(filings["rows"]) == set(tickers)
    candidates = []
    routes = []
    for cik, classes in issuers.items():
        selected = max(classes, key=lambda item: item["spyPositionUsd"])
        if cik == "0001652044":
            assert selected["securityId"] == "ISIN:US02079K3059"
        path = source_dir / "facts" / (cik + ".json")
        source = READ(path)
        filing, comparable, revenue, net, operating_income, business = qualify(selected, filings["rows"][cik], source, formation, source_dir)
        routes.append(business)
        weight = sum(row["spyPositionUsd"] for row in classes)
        candidates.append({"issuerId": cik, "ticker": tickers[cik], "securityId": selected["securityId"],
                           "formationClose": selected["formationClose"], "spyHoldingValue": weight,
                           "filing": filing, "facts": comparable, "revenue": revenue, "netIncome": net, "operatingIncome": operating_income,
                           "sourceSha256": HASH(path.read_bytes()), "originalSha256": source["originalSha256"]})
    included, excluded = [], []
    for row, route in zip(candidates, route_companies(routes)):
        row["route"] = route
        if route["route"] != "operating":
            excluded.append({**row, "reason": "outside-the-operating-company-model"})
        elif row["revenue"] is None or row["netIncome"] is None:
            excluded.append({**row, "reason": "missing-reconciled-filing-earnings"})
        elif min(row["revenue"], row["netIncome"]) <= 0 or row["operatingIncome"] is not None and row["operatingIncome"] <= 0:
            excluded.append({**row, "reason": "formation-earnings-not-positive"})
        else:
            included.append({**row, "signals": POWER["signals"](row["facts"], model)})
    # The ETF holding values are proportional to investable index weight.
    center = POWER["weighted_center"]([{**row, "marketCap": row["spyHoldingValue"]} for row in included])
    settings = {name: screen[key]["settings"] for name, key in (
        ("revenueOnly", "revenueOnlySelectedOnEarlierFour"), ("revenueAndMargins", "selectedOnEarlierFour"))}
    for row in included:
        relative = tuple(row["signals"][key] - center[key] if row["signals"] else 0 for key in ("revenueGrowth", "marginGrowth"))
        quote = row["formationClose"]
        row["forecasts"] = {str(h): {"fixed8": quote * 1.08 ** h, "fixed10": quote * 1.10 ** h}
                            for h in POWER["HORIZONS"]}
        for name, setting in settings.items():
            terms = tuple(setting[key] for key in ("revenueWeight", "marginWeight", "annualPersistence", "annualLogThreshold"))
            change = EXPANSION["expansion_increment"](*relative, terms)
            for h in POWER["HORIZONS"]:
                row["forecasts"][str(h)][name] = quote * EXPANSION["adjusted_factor"](change, h, setting["annualPersistence"])
    if "pricedGrowthSha256" in registration:
        recipe = RESEARCH / "fair-value-priced-growth-score.json"
        assert HASH(recipe.read_bytes()) == registration["pricedGrowthSha256"]
        priced = runpy.run_path(str(ROOT / "scripts/valuation-research-priced-growth.py"))
        setting = READ(recipe)["models"]["growthHurdle"]
        terms = priced["Terms"](*(setting[key] for key in priced["Terms"]._fields))
        results = priced["formation_rows"](included, center, "spyHoldingValue", model["marginFloor"])
        for row, item in zip(included, results):
            assert row["issuerId"] == item["issuerId"]
            for h in POWER["HORIZONS"]:
                baseline = row["formationClose"] * (1 + setting["assumedAnnualGrowth"]) ** h
                multiplier = priced["factor"](item, h, terms, setting["approach"])
                row["forecasts"][str(h)]["pricedGrowth"] = baseline * multiplier
        settings["pricedGrowth"] = setting
    return {"role": registration.get("forecastRole", "september-2021-five-year-forecast-freeze"), "formation": formation, "terminal": registration["terminal"],
            "registrationSha256": HASH(registry.read_bytes()), "datedFilingsSha256": HASH(filings_path.read_bytes()),
            "weights": registration.get("weights", "September 2021 SPY positions grouped by issuer after applying the registered top-30 security-class cutoff."),
            "center": center, "settings": settings, "included": included, "excluded": excluded}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("formation_sources", type=Path)
    cli.add_argument("--registration", type=Path, default=REGISTRY)
    args = cli.parse_args()
    print(json.dumps(freeze(args.formation_sources, args.registration), indent=2))
