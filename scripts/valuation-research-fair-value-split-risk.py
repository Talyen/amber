"""Development-only split-risk and terminal-quote lead coverage for the frozen 2020 SPY pilot.

This is an aggregate discovery screen, not a price replay, validation, or a no-split proof.
It reads only the four explicitly named development inputs; it does not search archives.
"""

import argparse
import csv
from collections import defaultdict
from datetime import date
from hashlib import sha256
from io import StringIO
import json
import math
from pathlib import Path

PILOT_FORMATION_SHA = '2724db9b6a40984b5c48fbe79975999a88fd2cd76f0b04c8eccb30c651d9a98d'
PILOT_ROSTER_SHA = 'a16f0296388398c71543bc3a48d2b90bef81dd49e0d553f9a11015b81e6cb0c6'
POSITIONS_SHA = 'd726080b37ec2932d0f62480eea8981e9f817525e5985106a0c7f792df910659'
MARKET_SHA = 'fe9c17b28246ec2355fd84aede0960c610263e875022222b817907f0c0c8ed74'
FILING_SHA = '3fe51d8fcf9890c006b74ddc50f254d7b8177c13f4e0202ff3aba0b899260b93'
FORMATION_SHA = '4177fa401398b7701599290c243734b98d91fbdab083310a04bfb317e450ebc3'
START, END = date(2020, 6, 30), date(2025, 6, 30)


def pinned(path, expected):
    data = path.read_bytes()
    if sha256(data).hexdigest() != expected:
        raise ValueError(f'Unexpected input digest: {path}')
    return data


def aggregate(roster, positions, market_symbols, filing_issuers):
    ids = set()
    issuers = set()
    for row in roster:
        if (row['securityId'] in ids or row['issuerId'] in issuers or not row['ticker']
                or not math.isfinite(row['marketCap']) or row['marketCap'] <= 0):
            raise ValueError('Invalid or duplicate frozen roster')
        ids.add(row['securityId'])
        issuers.add(row['issuerId'])
    if not roster:
        raise ValueError('Empty frozen roster')
    indexed = {}
    for row in positions:
        key = row['securityId']
        if key in indexed:
            raise ValueError('Duplicate position')
        indexed[key] = row
    total = math.fsum(row['marketCap'] for row in roster)
    groups = defaultdict(list)
    for row in roster:
        pos = indexed.get(row['securityId'])
        if pos and (pos['issuerId'], pos['ticker']) != (row['issuerId'], row['ticker']):
            raise ValueError('Frozen security identity mismatch')
        # All flags are leads, never proof; overlapping indicators stay visible.
        market = row['ticker'] in market_symbols
        filing = row['issuerId'] in filing_issuers
        class_close = bool(pos and pos['terminalClassAndClose'] and pos['bothCloseLeads']
                           and pos['closes'].get(END.isoformat()))
        exit_lead = bool(pos and (pos['secPotentialCommonShareExit'] or pos['publishedDealLead']))
        for label, flag in (
            ('fullFrozenEligibleRoster', True), ('missingHistoricalPosition', pos is None),
            ('marketSplitLead', market), ('filingSplitIntervalLead', filing),
            ('eitherSplitLead', market or filing), ('bothSplitLeads', market and filing),
            ('terminalClassAndClosePlusNonconflictingCloseLeads', class_close),
            ('commonExitOrDealLead', exit_lead),
            ('classCloseAndNoSplitOrExitLeads', class_close and not (market or filing or exit_lead)),
        ):
            if flag:
                groups[label].append(row['marketCap'])
    names = ('fullFrozenEligibleRoster', 'missingHistoricalPosition', 'marketSplitLead',
             'filingSplitIntervalLead', 'eitherSplitLead', 'bothSplitLeads',
             'terminalClassAndClosePlusNonconflictingCloseLeads', 'commonExitOrDealLead',
             'classCloseAndNoSplitOrExitLeads')
    return {name: {'issuers': len(groups[name]),
                   'formationMarketCapShare': math.fsum(groups[name]) / total}
            for name in names}


def screen(pilot_path, positions_path, market_path, filing_path):
    pilot_bytes = pilot_path.read_bytes()
    pilot = json.loads(pilot_bytes)
    positions = json.loads(pinned(positions_path, POSITIONS_SHA))
    roster_sha = sha256(json.dumps(pilot['roster'], sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if (pilot['role'] != 'development-fair-value-forecast-freeze'
            or pilot['formation'][:10] != START.isoformat()
            or pilot['formationSha256'] != PILOT_FORMATION_SHA or roster_sha != PILOT_ROSTER_SHA
            or positions['formationSha256'] != FORMATION_SHA):
        raise ValueError('Unexpected development formation')
    market = set()
    for row in csv.DictReader(StringIO(pinned(market_path, MARKET_SHA).decode())):
        day = date.fromisoformat(row['ex_date'])
        if START < day <= END and float(row['to_factor']) != float(row['for_factor']):
            market.add(row['act_symbol'])
    pinned(filing_path, FILING_SHA)
    import duckdb  # Same optional dependency used by valuation-research-public-split-sources.py.
    with duckdb.connect() as con:
        con.execute("SET timezone = 'UTC'")
        rows = con.execute('SELECT cik, detected_after::date, detected_before::date FROM read_parquet(?)',
                           [str(filing_path)]).fetchall()
    filing = {issuer for issuer, after, before in rows
              if after is None or before is None or (after <= END and before > START)}
    return {
        'schemaVersion': 1,
        'scope': 'Development-only discovery; no split-free or price-basis verification, payoff, or accuracy claim.',
        'window': {'after': START.isoformat(), 'through': END.isoformat()},
        'sourceSha256': {'frozenForecast': sha256(pilot_bytes).hexdigest(), 'frozenRoster': roster_sha,
                         'replayedHistoricalPositions': POSITIONS_SHA,
                         'marketSplitLeads': MARKET_SHA, 'filingSplitLeads': FILING_SHA},
        'denominator': 'All frozen profitable operating issuers with at least $10 billion formation market capitalization; no endpoint-based exclusions.',
        'limitations': [
            'Source absence does not establish that a split did not occur. Filing leads are issuer-level with uncertain effective intervals; ticker leads can miss symbol changes.',
            'Class and terminal close are matched to a fund holding and the historical replay requires nonconflicting entry and exit close leads. The terminal quote split basis is not independently verified.',
            'Overlapping categories are not additive. Capitalization shares use the original frozen roster weights, including missing outcomes.',
        ],
        'coverage': aggregate(pilot['roster'], positions['positions'], market, filing),
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('frozen_forecast', type=Path)
    parser.add_argument('replayed_positions', type=Path)
    parser.add_argument('market_split_csv', type=Path)
    parser.add_argument('filing_split_parquet', type=Path)
    args = parser.parse_args()
    print(json.dumps(screen(args.frozen_forecast, args.replayed_positions, args.market_split_csv, args.filing_split_parquet), indent=2))
