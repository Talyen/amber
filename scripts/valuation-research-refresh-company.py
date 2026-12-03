"""Build a company valuation snapshot from a dated public source packet."""

import argparse
from collections import defaultdict
from datetime import date, datetime, time, timedelta, timezone
import json
import math
from pathlib import Path
import re
import runpy
import subprocess
from tempfile import TemporaryDirectory

from lxml import html

HERE = Path(__file__).resolve().parent
DECISION = runpy.run_path(str(HERE / "valuation-research-company-decision.py"))
RANKING = runpy.run_path(str(HERE / "valuation-research-company-ranking.py"))
CURRENT = DECISION["CURRENT"]
READ, HASH, RESEARCH = (DECISION[k] for k in ("READ", "HASH", "RESEARCH"))
SCENARIOS = ("noMultipleExpansion", "compressedExitMultiple", "fiveYearGrowthCompressedExit")


def normalized_ticker(ticker):
    return re.sub(r"[. ]+", "-", ticker.strip().upper())


def exchange_close(day, calendar):
    session = date.fromisoformat(day)
    if (not calendar["from"] <= day <= calendar["through"] or day in calendar["closed"] or session.weekday() >= 5):
        raise ValueError(f"The exchange calendar has no regular session on {day}.")
    hour = 13 if day in calendar["earlyCloses"] else 16
    return datetime.combine(session, time(hour), CURRENT["ZONE"]).astimezone(timezone.utc)


def prepare_pins(packet, identity_pins, sponsor, cta_leads, calendar):
    identity_report_path = identity_pins / "report.json"
    report = READ(identity_report_path)
    old_ledger = identity_pins / "class-ledger.json"
    assert HASH(old_ledger.read_bytes()) == report["classLedgerSha256"]
    quotes = READ(cta_leads)
    day = quotes["session"]
    close = exchange_close(day, calendar)
    if day < report["referenceSession"]["date"] or close > datetime.now(timezone.utc):
        raise ValueError("The identity ledger and the price tape must both be available by the completed session.")
    fund_matches = report["funds"]
    assert {fund["ticker"] for fund in fund_matches} == {"SPY", "IVV"}
    assert all(datetime.fromisoformat(fund["acceptedAt"]) < close for fund in fund_matches)
    positions = CURRENT["sponsor_positions"](sponsor, day)
    marks = defaultdict(list)
    for ticker, evidence in quotes["quotes"].items():
        marks[normalized_ticker(ticker)].append(evidence)
    prepared = []
    for row in READ(old_ledger):
        ticker, cusip = row["ticker"], row["cusip"]
        if not row["exactClass"] or not row["cik"] or cusip not in positions or not ticker:
            continue
        if normalized_ticker(positions[cusip]["shareTicker"]) != ticker:
            continue
        market = marks[ticker]
        price = float(market[0]["close"]) if (row["exchange"] == "NYSE" and len(market) == 1
                                                and market[0]["venue"] == "NYSE") else None
        if price is not None and (not math.isfinite(price) or price <= 0):
            raise ValueError(f"Invalid primary quote for {ticker}.")
        prepared.append(row | {"ctaCloseLead": price})
    encoded = (json.dumps(prepared, sort_keys=True) + "\n").encode()
    receipt = {"referenceSession": {"date": day, "closeAt": close.isoformat()},
               "funds": fund_matches, "classLedgerSha256": HASH(encoded),
               "priorIdentityReceiptSha256": HASH(identity_report_path.read_bytes()),
               "ctaSourceSha256": quotes["sourceSha256"], "ctaLeadLedgerSha256": HASH(cta_leads.read_bytes()),
               "sponsor": {"fund": "SPY", "date": day, "sourceSha256": HASH(sponsor.read_bytes())},
               "sponsorClasses": len(positions), "identifiedClasses": len(prepared)}
    if "issuerLimit" in report:
        receipt["issuerLimit"] = report["issuerLimit"]
    pinned = packet / "pins"
    if pinned.exists():
        if READ(pinned / "report.json") == receipt:
            return
        raise FileExistsError("Use a new packet directory for a different dated source receipt.")
    with TemporaryDirectory(prefix=".pin-stage-", dir=packet) as scratch:
        stage = Path(scratch) / "pins"
        stage.mkdir()
        (stage / "class-ledger.json").write_bytes(encoded)
        (stage / "spy-sponsor-daily.xlsx").write_bytes(sponsor.read_bytes())
        (stage / "report.json").write_text(json.dumps(receipt, indent=2) + "\n")
        stage.rename(pinned)


def prepare_latest(packet, identity_pins, calendar, after_session=None):
    def sponsor_holdings(sponsor):
        day, holdings = CURRENT["sponsor_holdings"](sponsor)
        if after_session is not None and date.fromisoformat(day) <= after_session:
            raise SystemExit(f"Most recent published holdings session is {day}. A refresh requires a session after {after_session}.")
        return day, holdings

    destination = packet / "raw-market"
    if destination.exists():
        if after_session is not None:
            sponsor_holdings(destination / "spy-sponsor-daily.xlsx")
    else:
        if (packet / "pins").exists():
            raise FileExistsError("Use a new packet directory to collect a new market session.")
        collector = runpy.run_path(str(HERE / "valuation-research-company-public-packet.py"))
        with TemporaryDirectory(prefix=".market-stage-", dir=packet) as scratch:
            stage = Path(scratch) / "raw-market"
            stage.mkdir()
            collector["collect_session"](stage, sponsor_holdings, exchange_close, calendar)
            stage.rename(destination)
    prepare_pins(packet, identity_pins, destination / "spy-sponsor-daily.xlsx", destination / "cta-close-leads.json", calendar)


def evaluations(companies, watchlist):
    by_name = {company["ticker"]: company for company in companies}
    return {h: {scenario: [ticker for ticker in watchlist if
                           (case := by_name[ticker]["horizons"][h]["underwriting"].get(scenario))
                           and case["clearsDiscountAtReportedSalesGrowth"]]
                for scenario in SCENARIOS} for h in ("3", "5", "7")}


def declared_cash_dividends(manifest, input_data, cutoff, calendar):
    next_day = cutoff.date() + timedelta(days=1)
    while next_day.weekday() >= 5 or next_day.isoformat() in calendar["closed"]:
        next_day += timedelta(days=1)
    exchange_close(next_day.isoformat(), calendar)
    dividends = {}
    record_date = f"{next_day:%B} {next_day.day}, {next_day.year}"
    for item in READ(manifest):
        issuer, ticker = item["issuerId"], item["ticker"]
        raw = (manifest.parent / Path(item["url"]).name).read_bytes()
        if HASH(raw) != item["sha256"] or item["recordDate"] != next_day.isoformat():
            raise ValueError(f"The next-session dividend receipt does not match its evidence for {ticker}.")
        catalog = CURRENT["read_source"](input_data / "catalogs", issuer, {})
        recent = catalog["filings"]["recent"]
        accession = item["accession"]
        index = recent["accessionNumber"].index(accession)
        accepted = datetime.fromisoformat(recent["acceptanceDateTime"][index].replace("Z", "+00:00"))
        sec_path = f"https://www.sec.gov/Archives/edgar/data/{int(issuer)}/{accession.replace('-', '')}/"
        announcement = " ".join(html.fromstring(raw).text_content().split())
        amount = item["amountUsd"]
        if (int(catalog["cik"]) != int(issuer) or recent["form"][index] != "8-K" or accepted >= cutoff
                or not item["url"].startswith(sec_path) or not (math.isfinite(amount) and amount > 0)
                or f"${amount:.2f} per share" not in announcement
                or f"of record on {record_date}" not in announcement or (issuer, ticker) in dividends):
            raise ValueError(f"The dividend must match a dated SEC announcement for {ticker}.")
        dividends[(issuer, ticker)] = item | {"acceptedAt": accepted.isoformat()}
    return dividends


def formation_input_view(snapshot, periodic, expanded):
    companies = {}
    contexts = {}
    for label, book in (("periodic", periodic), ("includingProvisional", expanded)):
        securities = []
        for row in book["rows"]:
            security = row["securityId"]
            economics = row["operatingEconomics"] or {}
            inputs = {
                "issuerId": row["issuerId"], "securityId": security, "ticker": row["ticker"], "filing": row["filing"],
                "priceUsdPerShare": row["price"], "quoteEvidence": row["priceEvidence"], "capitalizationUsd": row["weight"],
                "comparablePeriods": row["facts"], "dilutedShareEvidence": row["shareEvidence"],
                "netIncomeUsd": row["netIncome"], "signals": row["signals"], "health": row["screenHealth"],
                "latestVerifiedBalance": economics.get("latestBalance"), "annualRecords": row["annualRecords"],
            }
            if companies.setdefault(security, inputs) != inputs:
                raise ValueError(f"Formation inputs for {security} disagree across the filing universes.")
            securities.append(security)
        if len(set(securities)) != len(securities):
            raise ValueError(f"Duplicate share class in the {label} formation universe.")
        contexts[label] = {"securities": securities, "medianOperatingLogGrowth": book["medianOperatingLogGrowth"],
                           "medianOperatingMultiple": book["medianMultiple"]}

    forecast_context = {
        row["securityId"]: "includingProvisional" if row.get("sourceTier") == "provisional-earnings-release" else "periodic"
        for row in snapshot["companies"]
    }
    if companies.keys() != forecast_context.keys():
        raise ValueError("Formation inputs and the dated snapshot cover different securities.")
    for security, context in forecast_context.items():
        if security not in contexts[context]["securities"]:
            raise ValueError(f"{security} is missing from its forecast peer context.")
        companies[security]["forecastPeerContext"] = context
    return {
        "schemaVersion": 1, "formation": snapshot["formation"], "cutoffUtc": snapshot["sources"]["screenRegistration"]["cutoffUtc"],
        "snapshotSha256": HASH((DECISION["snapshot_json"](snapshot) + "\n").encode()),
        "registrationSha256": snapshot["registrationSha256"], "sources": snapshot["sources"],
        "peerContexts": contexts, "companies": list(companies.values()), "withheld": snapshot["withheld"],
    }


def challenger_report(snapshot, periodic, expanded):
    trial = runpy.run_path(str(HERE / "valuation-research-current-challenger-sensitivity.py"))
    signature = HASH((DECISION["snapshot_json"](snapshot) + "\n").encode())
    return trial["compare"](snapshot, signature, periodic, expanded)


def publish_preview(directory, snapshot, periodic, expanded):
    directory = directory.resolve()
    sources = snapshot["sources"]
    if not sources["capture"]:
        raise ValueError("An Amber preview bundle requires a retained public capture manifest.")
    if directory.exists():
        raise FileExistsError(f"Use a new directory for a qualified Amber preview: {directory}")
    directory.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix=".amber-preview-", dir=directory.parent) as work:
        stage = Path(work) / "bundle"
        stage.mkdir(mode=0o700)
        files = {
            "formation-inputs.json": formation_input_view(snapshot, periodic, expanded),
            "forecasts.json": snapshot,
            "challenger-sensitivity.json": challenger_report(snapshot, periodic, expanded),
        }
        digests = {}
        for name, data in files.items():
            content = (DECISION["snapshot_json"](data) + "\n").encode()
            (stage / name).write_bytes(content)
            digests[name] = HASH(content)
        checked = subprocess.run(
            ["node", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--experimental-strip-types",
             str(HERE / "valuation-research-operating-price-parity.ts"), *(str(stage / name) for name in files)],
            cwd=HERE.parent, stdout=subprocess.PIPE, text=True, check=True,
        )
        parity = json.loads(checked.stdout)
        if (parity["formation"], parity["inputSha256"], parity["snapshotSha256"]) != (
                snapshot["formation"], digests["formation-inputs.json"], digests["forecasts.json"]):
            raise ValueError("The parity check used different company forecasts.")
        receipt = {
            "schemaVersion": 1,
            "formation": snapshot["formation"],
            "cutoffUtc": sources["screenRegistration"]["cutoffUtc"],
            "inputSha256": digests["formation-inputs.json"],
            "snapshotSha256": digests["forecasts.json"],
            "classSourceReceiptSha256": sources["classSourceReceiptSha256"],
            "publicCaptureManifestSha256": sources["capture"]["manifestSha256"],
            "challengerSensitivitySha256": digests["challenger-sensitivity.json"],
            "parity": parity,
        }
        receipt_bytes = (DECISION["snapshot_json"](receipt) + "\n").encode()
        (stage / "qualification.json").write_bytes(receipt_bytes)
        stage.rename(directory)
    return receipt | {"qualificationSha256": HASH(receipt_bytes)}


def refresh(packet, calendar_path, releases_path=None, *, download=False, original_statements=None,
            original_share_counts=None, challenger_sensitivity=False, formation_inputs=False, issuer_limit=None,
            preview_directory=None):
    coverage_path = packet / "pins/report.json"
    coverage = READ(coverage_path)
    session = coverage["referenceSession"]
    cutoff = datetime.fromisoformat(session["closeAt"])
    if cutoff.tzinfo is None or cutoff > datetime.now(timezone.utc):
        raise ValueError("The packet must identify a completed exchange close.")
    cut = cutoff.astimezone(CURRENT["ZONE"])
    day = cut.date().isoformat()
    calendar = READ(calendar_path)
    if session["date"] != day or cutoff != exchange_close(day, calendar):
        raise ValueError(f"The packet cutoff disagrees with the exchange calendar for {day}.")
    template = READ(CURRENT["REGISTER"])
    ledger = packet / "pins/class-ledger.json"
    sponsor = packet / "pins/spy-sponsor-daily.xlsx"
    policy = template | {"role": "Dated company valuation screen", "formation": day,
                         "cutoffUtc": cutoff.astimezone(timezone.utc).isoformat(),
                         "classLedgerSha256": HASH(ledger.read_bytes()), "sponsorSha256": HASH(sponsor.read_bytes())}
    updated_limit = issuer_limit if issuer_limit is not None else coverage.get("issuerLimit")
    if updated_limit is not None:
        if type(updated_limit) is not int or updated_limit < template["issuerLimit"]:
            raise ValueError("Invalid expanded issuer limit in the dated source receipt.")
        policy["issuerLimit"] = updated_limit
    if day != template["formation"]:
        policy["inputs"] = policy["inputs"].replace("November 30 SPY fund weight", f"{day} SPY fund weight")
    if (coverage["classLedgerSha256"] != policy["classLedgerSha256"] or coverage["sponsor"]["date"] != day
            or coverage["sponsor"]["sourceSha256"] != policy["sponsorSha256"]):
        raise ValueError("The ticker ledger, holdings and dated source receipt disagree.")
    public = packet / "public"
    if download and not public.exists():
        roster = CURRENT["sponsor_roster"](ledger, sponsor, day, policy["issuerLimit"])
        collector = runpy.run_path(str(HERE / "valuation-research-company-public-packet.py"))
        collector["capture"](packet, roster, day, cutoff, policy["maxFilingAgeDays"])
    input_data = public if public.exists() else packet
    dividend_manifest = packet / "pins/declared-cash-dividends.json"
    dividends = declared_cash_dividends(dividend_manifest, input_data, cut, calendar) if dividend_manifest.is_file() else {}
    if dividends:
        policy["declaredCashDividendsSha256"] = HASH(dividend_manifest.read_bytes())
        policy["inputs"] += " A documented ordinary cash dividend with a next-session record date may reconcile a lower fund-implied price. Use the actual closing quote for valuation."
    if original_statements:
        policy["originalStatementsSha256"] = HASH((original_statements / "sources.json").read_bytes())
    if original_share_counts:
        policy["originalShareCountsSha256"] = HASH((original_share_counts / "sources.json").read_bytes())
    capture = None
    expected = None
    if public.exists():
        manifest = public / "capture.json"
        recorded = READ(manifest)
        if recorded["formation"] != day or datetime.fromisoformat(recorded["cutoffUtc"]) != cutoff:
            raise ValueError("The public capture and the dated price packet describe different exchange sessions.")
        expected = {name: item["sha256"] for name, item in recorded["files"].items() if "sha256" in item}
        capture = {"manifestSha256": HASH(manifest.read_bytes()), "retrievedAtUtc": recorded["retrievedAtUtc"],
                   "missingFiles": {name: item["unavailable"] for name, item in recorded["files"].items() if "unavailable" in item}}
    ref_path = RESEARCH / "fair-value-undervaluation-registration.json"
    ranking_path = RANKING["REG"]
    ref, rank_rules = READ(ref_path), READ(ranking_path)
    reports = READ(releases_path) if releases_path else []
    with TemporaryDirectory(prefix="amber-company-refresh-") as work:
        registry = Path(work) / "registration.json"
        registry.write_text(json.dumps(policy, sort_keys=True) + "\n")
        base = CURRENT["run"](input_data, ledger, sponsor, dividends=dividends, registration=registry,
                              original_statements=original_statements, original_share_counts=original_share_counts)
        if expected is not None and base["sources"] != expected:
            raise ValueError("The public source data changed after capture.")
        stated = {meta["issuerId"]: DECISION["build_release"](meta, base, input_data, releases_path.parent, screen_rules=policy)
                  for meta in reports}
        assert len(stated) == len(reports)
        expanded = CURRENT["run"](input_data, ledger, sponsor, registration=registry, earnings_releases=stated,
                                  dividends=dividends, original_statements=original_statements,
                                  original_share_counts=original_share_counts) if stated else base
    assert expanded["sources"] == base["sources"]

    regular = [DECISION["targets"](r, ref, base["book"]["medianMultiple"]) for r in base["book"]["rows"]]
    provisional = []
    for row in expanded["book"]["rows"]:
        if row["issuerId"] in stated:
            assert row["filing"]["form"] == "8-K"
            item = DECISION["targets"](row, ref, expanded["book"]["medianMultiple"])
            provisional.append(item | {"sourceTier": "provisional-earnings-release",
                                       "previousScreenExclusion": stated[row["issuerId"]]["priorExclusion"]["reason"]})
    assert {r["issuerId"] for r in provisional} <= stated.keys()
    threshold = ref["minimumDiscount"]
    short = [row for row in base["screen"]["callsAtPrimaryThreshold"]
             if row["longPeriodSensitivityDiscounts"]["5"] is not None and row["longPeriodSensitivityDiscounts"]["5"] >= threshold]
    short.sort(key=lambda row: -min(row["discountAtEachHorizon"]["5"], row["longPeriodSensitivityDiscounts"]["5"]))
    watchlist = [row["ticker"] for row in short]
    ranking = RANKING["rank_screen"](base, watchlist, rank_rules)["fiveYearRanking"]["upsideProtected"]
    snapshot = {"role": "Dated company valuation snapshot", "formation": day, "registrationSha256": base["registrationSha256"],
            "sources": {"screenRegistration": policy, "publicPacket": base["sources"], "capture": capture, "additionalReports": reports,
                        "classSourceReceiptSha256": HASH(coverage_path.read_bytes()), "calendarSha256": HASH(calendar_path.read_bytes()),
                        "rankingRegistrationSha256": HASH(ranking_path.read_bytes()),
                        "underwritingScriptSha256": HASH(Path(DECISION["UNDERWRITING"]["__file__"]).read_bytes())},
            "publishedPeriodicCoverage": len(regular), "provisionalCoverage": len(provisional),
            "coveredUniverse": base["issuerUniverse"], "discount": ref["minimumDiscount"], "benchmarkRates": ref["benchmarkRates"],
            "watchlist": watchlist, "priorityReview": ranking["watchlistOverlap"],
            "underwritingClearsHurdle": evaluations(regular, watchlist),
            "companies": regular + provisional, "withheld": expanded["withheld"]}
    if formation_inputs:
        return formation_input_view(snapshot, base["book"], expanded["book"])
    if challenger_sensitivity:
        return challenger_report(snapshot, base["book"], expanded["book"])
    if preview_directory is not None:
        return publish_preview(preview_directory, snapshot, base["book"], expanded["book"])
    return snapshot


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_packet", type=Path)
    parser.add_argument("--calendar", type=Path, default=RESEARCH / "prospective-calendar.json", help="exchange calendar covering the decision close")
    parser.add_argument("--earnings-releases", type=Path, help="metadata array with pinned original documents in the same directory")
    parser.add_argument("--original-statements", type=Path, help="pinned SEC statement calculations for missing operating income")
    parser.add_argument("--original-share-counts", type=Path, help="pinned SEC statements for unavailable or mis-scaled diluted shares")
    parser.add_argument("--issuer-limit", type=int, help="issuer limit from the registration when replaying an expanded packet")
    sources = parser.add_mutually_exclusive_group()
    sources.add_argument("--prepare-pins", nargs=3, type=Path, metavar=("IDENTITY_PINS", "SPONSOR", "CTA_LEADS"),
                         help="attach dated holdings and official close leads to unchanged verified share classes")
    sources.add_argument("--latest-available", type=Path, metavar="IDENTITY_PINS",
                         help="download the latest published holdings session and collect its price and filing inputs")
    parser.add_argument("--after-session", type=date.fromisoformat, metavar="YYYY-MM-DD",
                        help="require holdings newer than this session when using --latest-available")
    parser.add_argument("--fetch-public", action="store_true", help="collect SEC filings and price series for the prepared session")
    reports = parser.add_mutually_exclusive_group()
    reports.add_argument("--challenger-sensitivity", action="store_true",
                         help="compare both frozen operating challengers on the dated shortlist")
    reports.add_argument("--formation-inputs", action="store_true",
                         help="emit source-qualified company facts and dated peer membership")
    reports.add_argument("--amber-preview", type=Path, metavar="DIRECTORY",
                         help="qualify forecast parity and write a new dated Amber preview bundle")
    args = parser.parse_args()
    if args.after_session is not None and args.latest_available is None:
        parser.error("--after-session requires --latest-available")
    if args.latest_available:
        args.source_packet.mkdir(parents=True, exist_ok=True)
        prepare_latest(args.source_packet, args.latest_available, READ(args.calendar), args.after_session)
    if args.prepare_pins:
        prepare_pins(args.source_packet, *args.prepare_pins, READ(args.calendar))
    print(DECISION["snapshot_json"](refresh(args.source_packet, args.calendar, args.earnings_releases,
                                           download=args.fetch_public or args.latest_available is not None,
                                           original_statements=args.original_statements,
                                           original_share_counts=args.original_share_counts,
                                           challenger_sensitivity=args.challenger_sensitivity,
                                           formation_inputs=args.formation_inputs, issuer_limit=args.issuer_limit,
                                           preview_directory=args.amber_preview)))
