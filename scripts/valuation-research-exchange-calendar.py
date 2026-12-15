import argparse
import hashlib
import json
import re
from calendar import day_name, month_name
from datetime import date, timedelta
from html.parser import HTMLParser
from pathlib import Path
from urllib.request import Request, urlopen

NYSE_URL = "https://www.nyse.com/trade/hours-calendars"
MONTHS = {name: index for index, name in enumerate(month_name) if index}
DATES = re.compile(r"\b(" + "|".join(day_name) + r"),\s+(" + "|".join(MONTHS) + r")\s+(\d{1,2})\b(?:,\s*(\d{4})\b)?")
EARLY_CLOSE = re.compile(r"^\*+\s*.*?\bclose early at 1:00\s*p\.m\.", re.I)
REQUIRED_HOLIDAYS = {
    "New Year's Day", "Martin Luther King, Jr. Day", "Washington's Birthday", "Good Friday",
    "Memorial Day", "Juneteenth National Independence Day", "Independence Day", "Labor Day",
    "Thanksgiving Day", "Christmas Day",
}


class CalendarPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tables = []
        self.paragraphs = []
        self.table = self.row = self.cell = self.paragraph = None

    def handle_starttag(self, tag, attrs):
        if tag == "table":
            self.table = []
        elif tag == "tr" and self.table is not None:
            self.row = []
        elif tag in {"th", "td"} and self.row is not None:
            self.cell = []
        elif tag == "p":
            self.paragraph = []

    def handle_data(self, text):
        if self.cell is not None:
            self.cell.append(text)
        if self.paragraph is not None:
            self.paragraph.append(text)

    def handle_endtag(self, tag):
        if tag in {"th", "td"} and self.cell is not None:
            self.row.append(" ".join("".join(self.cell).split()))
            self.cell = None
        elif tag == "tr" and self.row is not None:
            self.table.append(self.row)
            self.row = None
        elif tag == "table" and self.table is not None:
            self.tables.append(self.table)
            self.table = None
        elif tag == "p" and self.paragraph is not None:
            self.paragraphs.append(" ".join("".join(self.paragraph).split()))
            self.paragraph = None


def resolve_date(match, year):
    weekday, month, day, stated_year = match.groups()
    if year is None or (stated_year and int(stated_year) != year):
        raise ValueError("NYSE printed a date outside its calendar year column.")
    result = date(year, MONTHS[month], int(day))
    if weekday != day_name[result.weekday()] or result.weekday() >= 5:
        raise ValueError(f"Invalid NYSE trading weekday for {result}.")
    return result


def published_exceptions(raw):
    document = CalendarPage()
    document.feed(raw.decode("utf-8"))
    [table] = [table for table in document.tables if table and table[0] and table[0][0] == "Holiday"]
    years = [int(year) for year in table[0][1:]]
    if not years or years != list(range(min(years), max(years) + 1)):
        raise ValueError("NYSE holiday years are missing, repeated, or nonconsecutive.")
    holidays = [row[0].replace("’", "'") for row in table[1:]]
    if len(set(holidays)) != len(holidays) or not REQUIRED_HOLIDAYS.issubset(holidays):
        raise ValueError("NYSE holiday table omitted or repeated a required row.")
    closed = set()
    for holiday, row in zip(holidays, table[1:]):
        if len(row) != len(years) + 1:
            raise ValueError(f"NYSE holiday row has a missing year for {holiday}.")
        for year, value in zip(years, row[1:]):
            if holiday == "New Year's Day" and re.fullmatch(r"[\u2014–-]\*?", value) and date(year, 1, 1).weekday() == 5:
                continue
            match = DATES.match(value)
            if not match or not re.fullmatch(r"\**(?:\s*\([^()]+\))?", value[match.end():]):
                raise ValueError(f"NYSE holiday date is missing or ambiguous for {holiday}, {year}.")
            value = resolve_date(match, year)
            if value in closed:
                raise ValueError(f"NYSE listed more than one holiday for {value}.")
            closed.add(value)
    early = set()
    for text in document.paragraphs:
        if not EARLY_CLOSE.match(text):
            continue
        # The first sentence with dates ends before the separate late-session venue rules.
        dates = list(DATES.finditer(text.split(". NYSE", 1)[0]))
        if not dates:
            raise ValueError("NYSE early-close note has no readable dates.")
        for match in dates:
            stated_year = match.group(4)
            value = resolve_date(match, int(stated_year) if stated_year else None)
            if value.year not in years or value in closed:
                raise ValueError(f"NYSE early-close note conflicts with the holiday table for {value}.")
            early.add(value)
    if not early:
        raise ValueError("NYSE early-close notes are missing.")
    return years, closed, early


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encode(data):
    return (json.dumps(data, indent=2) + "\n").encode()


def plan_calendar(registered_bytes, source_bytes):
    registered = json.loads(registered_bytes)
    years, closed, early = published_exceptions(source_bytes)
    registered_from, through = map(date.fromisoformat, (registered["from"], registered["through"]))
    if registered["schemaVersion"] != 1 or registered["timezone"] != "America/New_York" or through < registered_from:
        raise ValueError("Expected a versioned New York research calendar.")
    first = max(registered_from, date(years[0], 1, 1))
    last = min(through, date(years[-1], 12, 31))
    if first > last or last < through:
        raise ValueError("NYSE publication does not reach the end of the registered calendar.")
    for key, official in [("closed", closed), ("earlyCloses", early)]:
        saved = set(map(date.fromisoformat, registered[key]))
        changes = sorted(value.isoformat() for value in saved ^ official if first <= value <= last)
        if changes:
            raise ValueError(f"NYSE changed registered {key} dates. Reconcile the calendar before extending: {', '.join(changes)}.")
    new_through = date(years[-1], 12, 31)
    extension = None
    if new_through > through:
        extension = {**registered, "through": new_through.isoformat()}
        for key, official in [("closed", closed), ("earlyCloses", early)]:
            extension[key] = [*registered[key], *(value.isoformat() for value in sorted(official) if value > through)]
    receipt = {
        "schemaVersion": 1,
        "source": NYSE_URL,
        "sourceSha256": digest(source_bytes),
        "registeredSha256": digest(registered_bytes),
        "registeredThrough": through.isoformat(),
        "publishedYears": years,
        "verifiedOverlap": {"from": first.isoformat(), "through": last.isoformat()},
        "status": "extension-ready" if extension else "current",
        "proposedCalendarSha256": digest(encode(extension)) if extension else None,
    }
    return receipt, extension


def download_calendar():
    request = Request(NYSE_URL, headers={"User-Agent": "AmberStocks research research@amberstocks.com"})
    with urlopen(request, timeout=20) as response:
        if response.geturl() != NYSE_URL:
            raise ValueError("NYSE calendar request redirected away from the registered source.")
        raw = response.read(4 * 1024 * 1024 + 1)
        if not raw or len(raw) > 4 * 1024 * 1024:
            raise ValueError("NYSE calendar response is empty or exceeds the source limit.")
        return raw


def archive_calendar(directory, original, raw, replay=False):
    source = directory / "nyse.html"
    if replay or source.exists():
        if source.read_bytes() != raw:
            raise ValueError("Archived NYSE publication content changed.")
    else:
        directory.mkdir(mode=0o700, parents=True, exist_ok=False)
        source.write_bytes(raw)
    receipt, extension = plan_calendar(original, raw)
    receipt_path = directory / "receipt.json"
    calendar_path = directory / "proposed-calendar.json"
    proposal = encode(extension) if extension else None
    if replay:
        if receipt_path.read_bytes() != encode(receipt) or (calendar_path.read_bytes() if calendar_path.exists() else None) != proposal:
            raise ValueError("NYSE calendar replay disagrees with the archived artifacts.")
    else:
        if proposal:
            calendar_path.write_bytes(proposal)
        receipt_path.write_bytes(encode(receipt))
    return receipt


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("collect", "replay", "watch"))
    parser.add_argument("registered", type=Path)
    parser.add_argument("archive", type=Path)
    args = parser.parse_args()
    original = args.registered.read_bytes()
    directory = args.archive
    if args.mode == "replay":
        receipt = archive_calendar(directory, original, (directory / "nyse.html").read_bytes(), replay=True)
    else:
        if args.mode == "collect" and directory.exists():
            raise FileExistsError("Use a fresh archive directory for a new collection.")
        raw = download_calendar()
        watch = args.mode == "watch"
        if watch:
            directory = directory / f"{digest(original)}-{digest(raw)}"
        receipt = archive_calendar(directory, original, raw, replay=watch and (directory / "receipt.json").is_file())
    print(json.dumps({**receipt, "archive": str(directory)}))


if __name__ == "__main__":
    main()
