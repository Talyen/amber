"""Corroborate chart-only cash events against original public filing documents."""

import argparse
from calendar import month_abbr, month_name
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from gzip import compress, decompress
from hashlib import sha256
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from threading import Event, Lock
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen


SEARCH = "https://efts.sec.gov/LATEST/search-index"
ARCHIVES = "https://www.sec.gov/Archives/edgar/data"
QUERIES = ('"dividend" "of record"', '"dividend" "payable"', '"cash dividend"')
AGENT = "AmberStocks research@amberstocks.com"
MONTHS = {name.lower(): i for months in (month_abbr, month_name) for i, name in enumerate(months) if name}
MONTHS["sept"] = 9
MONTH_PATTERN = "|".join(sorted(MONTHS, key=len, reverse=True))
DATE = re.compile(rf"\b({MONTH_PATTERN})\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?\s*,?\s+(20\d{{2}})\b", re.I)
NUMBER = r"(?:\d+(?:\.\d+)?|\.\d+)"
AMOUNT = re.compile(rf"(?:\$\s*({NUMBER})|({NUMBER})\s+cents?)\s*per\s+(?:common\s+|ordinary\s+)?share\b", re.I)
ROLE = {
    "recordDate": re.compile(r"\b(?:(?:shareholders|stockholders|holders) of record|record date)\b", re.I),
    "paymentDate": re.compile(r"\b(?:payable|will be paid|payment date)\b", re.I),
    "explicitExDate": re.compile(r"\b(?:ex[- ]dividend(?:\s+date)?|ex[- ]date)\b", re.I),
}


class Paragraphs(HTMLParser):
    """Keep short visible filing blocks separate from surrounding exhibits."""
    blocks = {"br", "div", "li", "p", "tr", "section", "hr", "h1", "h2", "h3", "h4", "pre"}
    invisible = {"style", "script", "ix:hidden", "ix:header", "noscript"}

    def __init__(self):
        super().__init__()
        self.paragraphs = []
        self.content = []
        self.hidden = []

    def flush(self):
        text = " ".join("".join(self.content).split())
        self.content.clear()
        if text:
            self.paragraphs.append(text)

    def handle_starttag(self, tag, attrs):
        if tag in self.invisible:
            self.hidden.append(tag)
        elif not self.hidden and tag in self.blocks:
            self.flush()

    def handle_endtag(self, tag):
        if self.hidden and tag == self.hidden[-1]:
            self.hidden.pop()
        elif not self.hidden and tag in self.blocks:
            self.flush()

    def handle_data(self, data):
        if not self.hidden:
            self.content.append(data)


def role_date(text, role):
    dates = set()
    for prefix in ROLE[role].finditer(text):
        tail = text[prefix.end():prefix.end() + 85]
        subsequent_roles = [other.search(tail) for other in ROLE.values()]
        end = min([match.start() for match in subsequent_roles if match] or [len(tail)])
        found = DATE.search(tail[:end])
        if found:
            month, day, year = found.groups()
            try:
                dates.add(date(int(year), MONTHS[month.lower()], int(day)).isoformat())
            except ValueError:
                continue
    return next(iter(dates)) if len(dates) == 1 else None


def match_disclosure(raw, event):
    html = Paragraphs()
    html.feed(raw.decode("utf-8", errors="replace"))
    html.close()
    html.flush()
    results = []
    for block in html.paragraphs:
        if len(block) > 1400 or not re.search(r"\bdividend\b", block, re.I) or re.search(r"\bpreferred\b", block, re.I):
            continue
        matches = set()
        for occurrence in AMOUNT.finditer(block):
            before = block[max(0, occurrence.start() - 26):occurrence.start()]
            after = block[occurrence.end():occurrence.end() + 32]
            if re.search(r"\bannualized\b", before, re.I) or re.match(r"\s+(?:on an?\s+)?annual(?:ized|ised)\b", after, re.I):
                continue
            dollars, cents = occurrence.groups()
            matches.add(Decimal(dollars) if dollars else Decimal(cents) / 100)
        if len(matches) != 1:
            continue
        amount = next(iter(matches))
        if abs(amount - Decimal(event["amount"])) > Decimal("0.0005"):
            continue
        roles = {role: role_date(block, role) for role in ROLE}
        if roles["explicitExDate"] and roles["explicitExDate"] != event["date"]:
            continue
        if event["date"] not in (roles["recordDate"], roles["explicitExDate"]) or not roles["paymentDate"]:
            continue
        if roles["paymentDate"] < event["date"] or amount <= 0:
            continue
        results.append({
            "amountPerShare": str(amount),
            "dateEvidence": "explicit-ex-date" if roles["explicitExDate"] else "record-date-agrees",
            "commonClassMentioned": bool(re.search(r"\b(?:common (?:stock|shares?|dividend)|ordinary shares?)\b", block, re.I)),
            **roles,
            "matchedParagraph": block,
        })
    return results


def targets(report, venue=None):
    rows = []
    for row in report["rows"]:
        if venue is not None and row["exchange"] != venue:
            continue
        for event in row["cashLeads"]:
            if event["status"] != "review" or event["reported"] or len(event["chartAmounts"]) != 1:
                continue
            amount, = event["chartAmounts"]
            try:
                cash = Decimal(str(amount))
            except InvalidOperation:
                continue
            if not re.fullmatch(r"\d{10}", row["issuerId"] or "") or not cash.is_finite() or cash <= 0:
                continue
            rows.append({"cik": row["issuerId"], "ticker": row["ticker"], "securityId": row["securityId"],
                         "date": date.fromisoformat(event["date"]).isoformat(), "amount": str(amount)})
    if not rows and venue is None:
        raise ValueError("No single chart-only cash leads are present.")
    return rows


def search_requests(events, start, end):
    ciks = sorted({event["cik"] for event in events})
    for offset in range(0, len(ciks), 40):
        group = ",".join(ciks[offset:offset + 40])
        for index, terms in enumerate(QUERIES):
            base = {"q": terms, "ciks": group, "forms": "8-K,6-K,10-Q", "dateRange": "custom", "startdt": start, "enddt": end}
            yield f"search-{offset}-{index}", base


def secure_documents(results, events):
    target_ciks = {event["cik"] for event in events}
    documents = {}
    for entry in results:
        filing = entry["_source"]
        ciks = filing.get("ciks", [])
        if len(ciks) != 1 or ciks[0] not in target_ciks:
            continue
        accession, separator, filename = entry["_id"].partition(":")
        if not separator or not re.fullmatch(r"\d{10}-\d{2}-\d{6}", accession) or not re.fullmatch(r"[\w.-]+\.(?:html?|txt)", filename, re.I):
            continue
        if not re.fullmatch(r"(?:8-K|6-K|10-Q|EX-99[\w.]*)", filing.get("file_type", "")):
            continue
        filed = date.fromisoformat(filing["file_date"]).isoformat()
        if not any(event["cik"] == ciks[0] and filed <= event["date"] for event in events):
            continue
        source = f"{ARCHIVES}/{int(ciks[0])}/{accession.replace('-', '')}/{filename}"
        documents[source] = {"cik": ciks[0], "accession": accession, "filed": filed,
                             "fileType": filing["file_type"], "source": source}
    return [documents[url] for url in sorted(documents)]


class Sources:
    def __init__(self, directory, mode):
        self.directory = directory
        self.mode = mode
        self.pause = Event()
        self.lock = Lock()
        self.last = 0
        self.receipts = {}

    def read(self, key, url):
        payload = self.directory / (key + ".gz")
        metadata = self.directory / (key + ".json")
        if metadata.exists():
            pin = json.loads(metadata.read_bytes())
            raw = decompress(payload.read_bytes()) if payload.exists() else None
            if pin["url"] != url or pin.get("sha256") != (sha256(raw).hexdigest() if raw is not None else None):
                raise ValueError(f"Source archive changed: {key}")
            self.receipts[key] = pin
            return raw
        if self.mode == "replay":
            raise ValueError(f"Missing archived source {key}")
        with self.lock:
            if not self.pause.is_set():
                sleep(max(0, self.last + 0.30 - monotonic()))
                self.last = monotonic()
        pin = {"url": url, "observedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds")}
        raw = None
        if self.pause.is_set():
            pin["failure"] = "withheld-after-sec-access-limit"
        else:
            try:
                with urlopen(Request(url, headers={"User-Agent": AGENT}), timeout=18) as response:
                    received = response.read(12 * 1024 * 1024 + 1)
                    if received and len(received) <= 12 * 1024 * 1024:
                        raw = received
                    else:
                        pin["failure"] = "empty-or-oversized"
            except HTTPError as error:
                if error.code in (403, 429):
                    self.pause.set()
                pin["failure"] = f"HTTP {error.code}"
            except (TimeoutError, URLError):
                pin["failure"] = "source-unavailable"
        if raw is not None:
            pending = payload.with_suffix(".part")
            pending.write_bytes(compress(raw, mtime=0))
            pending.replace(payload)
            pin["sha256"] = sha256(raw).hexdigest()
        with metadata.open("x") as out:
            json.dump(pin, out)
        self.receipts[key] = pin
        return raw


def screen(report_path, directory, mode, venue=None):
    report_bytes = report_path.read_bytes()
    report = json.loads(report_bytes)
    events = targets(report, venue)
    if not events:
        return {"schemaVersion": 1, "reportSha256": sha256(report_bytes).hexdigest(), "listingVenue": venue,
                "scope": "No eligible chart-only cash leads on the selected listing venue.", "results": [], "sources": {}}
    start = (min(date.fromisoformat(event["date"]) for event in events) - timedelta(days=80)).isoformat()
    end = max(event["date"] for event in events)
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    inputs = {"schemaVersion": 1, "reportSha256": sha256(report_bytes).hexdigest(), "queryFrom": start, "queryThrough": end}
    if venue is not None:
        inputs["listingVenue"] = venue
    manifest = directory / "inputs.json"
    if manifest.exists():
        if json.loads(manifest.read_bytes()) != inputs:
            raise ValueError("The archive binds another holding report or query window.")
    elif mode == "replay":
        raise ValueError("Replay requires archived inputs.")
    else:
        with manifest.open("x") as out:
            json.dump(inputs, out)
    read = Sources(directory, mode)
    hits = []
    for key, query in search_requests(events, start, end):
        for offset in range(0, 1000, 100):
            raw = read.read(f"{key}-{offset}", SEARCH + "?" + urlencode({**query, "from": offset}))
            if not raw:
                raise ValueError("SEC search returned no verified response. Retry with a fresh delivery.")
            page = json.loads(raw)["hits"]
            hits.extend(page["hits"])
            total = page["total"]
            if total["relation"] != "eq":
                raise ValueError("SEC did not report an exact result count.")
            if offset + len(page["hits"]) >= total["value"]:
                break
            if len(page["hits"]) != 100:
                raise ValueError("SEC search pagination did not return complete evidence.")
        else:
            raise ValueError("Search result exceeds the bounded archive window.")
    documents = secure_documents(hits, events)

    def search_filing(document):
        raw = read.read("document-" + sha256(document["source"].encode()).hexdigest(), document["source"])
        if not raw:
            return []
        return [(event["securityId"], event["date"], {**document, "sha256": sha256(raw).hexdigest(), **match})
                for event in events if event["cik"] == document["cik"] and document["filed"] <= event["date"]
                for match in match_disclosure(raw, event)]

    with ThreadPoolExecutor(max_workers=5) as workers:
        matches = [item for rows in workers.map(search_filing, documents) for item in rows]
    results = []
    for event in events:
        found = [proof for security, day, proof in matches if security == event["securityId"] and day == event["date"]]
        conflict = (len({Decimal(proof["amountPerShare"]) for proof in found}) > 1 or
                    any(len({proof[role] for proof in found if proof[role] is not None}) > 1 for role in ROLE))
        status = "source-disagreement" if conflict else (
            "explicit-ex-date" if any(proof["explicitExDate"] for proof in found) else "record-date-agrees" if found else "unresolved")
        results.append({**event, "status": status, "evidence": found})
    return {**inputs, "scope": "Public filing corroboration of chart-only cash leads, with record dates and explicit ex-dates distinguished.",
            "searchHitsBeforeDeduplication": len(hits), "candidateDocuments": len(documents),
            "availableDocuments": sum(pin.get("sha256") is not None for key, pin in read.receipts.items() if key.startswith("document-")),
            "sources": dict(sorted(read.receipts.items())), "results": results}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("mode", choices=("collect", "replay"))
    cli.add_argument("report", type=Path)
    cli.add_argument("archive", type=Path)
    cli.add_argument("--nyse-only", action="store_true")
    args = cli.parse_args()
    try:
        print(json.dumps(screen(args.report, args.archive, args.mode, "NYSE" if args.nyse_only else None), indent=2))
    except (ValueError, OSError, KeyError) as error:
        cli.exit(1, f"{error}\n")
