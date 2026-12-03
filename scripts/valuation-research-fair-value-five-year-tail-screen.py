"""Classify fixed-cohort action leads in the unverified July-September 2025 tail.

The absence of a lead is provisional and does not verify action completeness.
Only the four explicitly registered development sources are read.
"""
import argparse
import csv
from datetime import date
from hashlib import sha256
import json
import math
from pathlib import Path
import runpy
import sys
from zipfile import ZipFile

REGISTRATION = Path(__file__).resolve().parent.parent / 'research/valuation/fair-value-five-year-tail-registration.json'
FORECAST_SHA = '24dfcab0873a59da4af4e7de6ba490d9396d6b98308ea8e841a3efa5bf036ec5'
SOURCES = {
    'marketSplit': ('operating-size-horizons-2020q2/split-vintage.csv', 'fe9c17b28246ec2355fd84aede0960c610263e875022222b817907f0c0c8ed74'),
    'filingSplit': ('public-corporate-actions/ziplime-splits-0073c06.parquet', '3fe51d8fcf9890c006b74ddc50f254d7b8177c13f4e0202ff3aba0b899260b93'),
    'nasdaqHeadlines': ('historical-ranking-2020q2/nasdaq-action-headlines/2025.html', '639b30523543ede64f5c9a97c70df2d31000dbef8c302dcc05775af1d4891d44'),
    'secDelistingIndex': ('edgar-delisting-indexes/2025q3.zip', '4a7aa9003bee7ae1e44b71a95bb95a8c1bfdd9df574954161c42f2aa32dfc625'),
}
START, END = date(2025, 6, 30), date(2025, 9, 30)


def checked(path, digest):
    data = path.read_bytes()
    if sha256(data).hexdigest() != digest:
        raise ValueError(f'Unexpected source digest: {path}')
    return data


def collect(forecast_path, archive):
    registration_bytes = REGISTRATION.read_bytes()
    registration = json.loads(registration_bytes)
    if registration['schemaVersion'] != 1:
        raise ValueError('Unexpected registration schema')
    if registration['tailWindow'] != {'after': '2025-06-30', 'through': '2025-09-30',
                                      'nasdaqAnnouncementFrom': '2025-06-01', 'nasdaqAnnouncementThrough': '2025-10-15'}:
        raise ValueError('Unexpected registered tail window')
    forecast = json.loads(checked(forecast_path, FORECAST_SHA))
    if forecast['role'] != 'development-fair-value-forecast-freeze' or forecast['formation'][:10] != '2020-09-30':
        raise ValueError('Unexpected frozen development cohort')
    raw = {}
    for key, (name, expected) in SOURCES.items():
        if registration['tailSources'][key]['sha256'] != expected:
            raise ValueError(f'Unexpected registered source {key}')
        raw[key] = checked(archive / name, expected)
    market = set()
    for row in csv.DictReader(raw['marketSplit'].decode().splitlines()):
        if START < date.fromisoformat(row['ex_date']) <= END and float(row['to_factor']) != float(row['for_factor']):
            market.add(row['act_symbol'])
    import duckdb  # Same optional dependency as the existing public split source audit.
    with duckdb.connect() as con:
        con.execute("SET timezone = 'UTC'")
        records = con.execute('SELECT cik, detected_after::date, detected_before::date FROM read_parquet(?)',
                              [str(archive / SOURCES['filingSplit'][0])]).fetchall()
    filing = {issuer for issuer, after, before in records
              if after is None or before is None or (after <= END and before > START)}
    helpers = runpy.run_path(str(Path(__file__).with_name('valuation-research-historical-nasdaq-alerts.py')))
    headlines = helpers['alert_index'](raw['nasdaqHeadlines'], 2025)
    alerts = {symbol for day, title in headlines.values() if '2025-06-01' <= day <= '2025-10-15'
              for symbol in helpers['headline_symbols'](title)}
    with ZipFile(archive / SOURCES['secDelistingIndex'][0]) as index:
        lines = index.read('master.idx').decode('latin-1').splitlines()
    forms = set()
    for line in lines:
        fields = line.split('|', 4)
        if (len(fields) == 5 and fields[2] in ('25', '25/A', '25-NSE', '25-NSE/A')
                and '2025-07-01' <= fields[3] <= '2025-09-30' and fields[0].isdigit()):
            forms.add(fields[0].zfill(10))
    securities, issuers = set(), set()
    rows = []
    for row in forecast['roster']:
        sid, issuer, ticker, cap = (row[key] for key in ('securityId', 'issuerId', 'ticker', 'marketCap'))
        if sid in securities or issuer in issuers or not ticker or not math.isfinite(cap) or cap <= 0:
            raise ValueError('Invalid frozen cohort identity or capitalization')
        securities.add(sid)
        issuers.add(issuer)
        flags = [key for key, present in (
            ('market-split', ticker in market), ('filing-split-interval', issuer in filing),
            ('nasdaq-action-headline', ticker in alerts), ('sec-form25', issuer in forms)) if present]
        rows.append({'securityId': sid, 'flags': flags})
    return {'schemaVersion': 1, 'scope': 'development-tail-action-leads-not-verification',
            'forecastSha256': FORECAST_SHA, 'registrationSha256': sha256(registration_bytes).hexdigest(),
            'actionFromExclusive': START.isoformat(), 'through': END.isoformat(),
            'sources': {key: expected for key, (_, expected) in SOURCES.items()}, 'rows': rows}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('forecast', type=Path)
    parser.add_argument('archive', type=Path)
    parser.add_argument('output', type=Path, nargs='?')
    args = parser.parse_args()
    packet = collect(args.forecast, args.archive)
    raw = (json.dumps(packet, indent=2, sort_keys=True) + '\n').encode()
    if args.output:
        with args.output.open('xb') as stream:
            stream.write(raw)
        print(json.dumps({'sha256': sha256(raw).hexdigest(), 'issuers': len(packet['rows']),
                          'flagged': sum(bool(row['flags']) for row in packet['rows'])}))
    else:
        sys.stdout.buffer.write(raw)
