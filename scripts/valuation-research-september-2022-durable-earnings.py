"""Replay the registered durable earnings models on the September development cohort."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import runpy
import statistics

SCRIPTS = Path(__file__).resolve().parent
DURABLE = runpy.run_path(str(SCRIPTS / 'valuation-research-durable-earnings.py'))
BROAD = DURABLE['BROAD']
READ, HASH = DURABLE['READ'], DURABLE['HASH']
RESEARCH = SCRIPTS.parent / 'research/valuation'
REGISTER = RESEARCH / 'fair-value-september-2022-durable-earnings-registration.json'


def checked(path, digest):
    raw = path.read_bytes()
    if HASH(raw) != digest:
        raise ValueError(f'Unexpected digest: {path}')
    return json.loads(raw)


def forecast(book_path, source_dir):
    rules = READ(REGISTER)
    book = checked(book_path, rules['forecastSha256'])
    original = READ(DURABLE['REGISTER'])
    if HASH(DURABLE['REGISTER'].read_bytes()) != rules['durableRegistrationSha256']:
        raise ValueError('Durable earnings rules changed')
    economics = READ(DURABLE['ECON']['REGISTER'])
    if HASH(DURABLE['ECON']['REGISTER'].read_bytes()) != rules['economicsRegistrationSha256']:
        raise ValueError('Economics rules changed')
    manifest = checked(source_dir / 'share-facts.sources.json', rules['sourceManifestSha256'])
    bases = {r['securityId']: basis for r in book['rows'] if r.get('forecasts') and
             (basis := DURABLE['operating_basis'](r)) is not None}
    multiple = statistics.median(item['multiple'] for item in bases.values())
    growth = statistics.median(item['opGrowth'] for item in bases.values())
    prepared = checked(source_dir / 'initial-financials.json', rules['initialFinancialsSha256'])
    filing_by_issuer = {row['issuerId']: row['filing'] for row in
                        next(iter(prepared['inputRows'].values())) + prepared['excluded']
                        if 'issuerId' in row and 'filing' in row}
    results = {}
    for row in book['rows']:
        if not row['eligible']:
            continue
        filing = filing_by_issuer[row['issuerId']]
        source = manifest[filing['accession']]
        if (source['cik'], source['filed'], source['form']) != (row['issuerId'], filing['filed'], filing['form']):
            raise ValueError('Filing metadata does not match the source manifest')
        raw = gzip.decompress((source_dir / 'share-cache' / (row['issuerId'] + '.json.gz')).read_bytes())
        if hashlib.sha256(raw).hexdigest() != source['companyfactsSha256']:
            raise ValueError(f"Company facts changed: {row['issuerId']}")
        company = json.loads(raw)
        if str(company['cik']).zfill(10) != row['issuerId']:
            raise ValueError('Company facts issuer mismatch')
        annual = DURABLE['ECON']['annual_history'](company['facts'].get('us-gaap', {}), book['formation'],
                                                   original['annualHistoryYears'], verified_debt=True)
        result = DURABLE['forecast_company'](row, annual, bases[row['securityId']], multiple, growth, original, economics)
        results[row['securityId']] = {k: row[k] for k in ('price', 'issuerId', 'securityId', 'weight')} | result
    return {'registrationSha256': HASH(REGISTER.read_bytes()), 'formation': book['formation'],
            'sourceForecastSha256': rules['forecastSha256'], 'peerCount': len(bases), 'rows': results}


def score(forecast_path, outcome_path):
    registration = READ(REGISTER)
    book = READ(forecast_path)
    if book['registrationSha256'] != HASH(REGISTER.read_bytes()):
        raise ValueError('Forecast registration mismatch')
    outcome = checked(outcome_path, registration['scoreSha256'])
    if outcome['forecastSha256'] != registration['forecastSha256']:
        raise ValueError('Outcome forecast mismatch')
    cases = {case['securityId']: case for case in outcome['cases']}
    methods = (*DURABLE['CONTROLS'], *READ(DURABLE['REGISTER'])['methods'])
    rows, prices = [], {}
    for sid, row in book['rows'].items():
        case = cases[sid]
        rows.append(row | {'ticker': case['ticker'] or sid, 'forecasts': {'3': row['horizons']['3']['prices']}})
        prices[sid] = {'formationClose': row['price'], 'marketCap': row['weight'],
                       'observed': {'3': case['observedPrice']}}
    groups = {str(cut): BROAD['matched_metrics']([r for r in rows if r['weight'] >= cut], prices, 3,
                                                outcome['marketRatio'], methods=methods)
              for cut in (50_000_000_000, 100_000_000_000)}
    return {'registrationSha256': HASH(REGISTER.read_bytes()), 'forecastSha256': HASH(forecast_path.read_bytes()),
            'outcomeSha256': registration['scoreSha256'], 'groups': groups}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('forecast', 'score'))
    parser.add_argument('input', type=Path)
    parser.add_argument('source', type=Path)
    args = parser.parse_args()
    result = forecast(args.input, args.source) if args.mode == 'forecast' else score(args.input, args.source)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))


if __name__ == '__main__':
    main()
