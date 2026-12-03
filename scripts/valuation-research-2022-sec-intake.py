"""Replay the fixed June 2022 issuer metadata and original filing dates.

Fetch mode obtains SEC submissions metadata at no more than two requests per
second. The saved receipt preserves the formation cutoff and the source digest
for each original accession. Original CIK mappings require a separate 2022
share-class check.
"""
import argparse
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
import time
from urllib.request import Request, urlopen

REGISTRY = Path(__file__).resolve().parents[1] / 'research/valuation/operating-size-horizons-2020q2-freeze.json'
CANDIDATES_SHA = 'a984552d82ae6e8dd7d1bb54d2f4a38b6dbe72f4af0961da283645f96960b09c'
CUTOFF = datetime(2022, 6, 30, 20, 0, tzinfo=timezone.utc)
CONTACT = 'Amber Research research@amberstocks.com'
last_request = 0.0


def checked(path, digest):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError(f'Changed formation source: {path}')
    return raw


def read_catalog(directory, name, fetch):
    global last_request
    if not re.fullmatch(r'CIK\d{10}(?:-submissions-\d{3})?\.json', name):
        raise ValueError('Unexpected SEC catalog filename')
    path = directory / name
    url = 'https://data.sec.gov/submissions/' + name
    if not path.exists() and fetch:
        delay = .5 - (time.monotonic() - last_request)
        if delay > 0:
            time.sleep(delay)
        request = Request(url, headers={'User-Agent': CONTACT, 'Accept-Encoding': 'identity'})
        last_request = time.monotonic()
        with urlopen(request, timeout=25) as response:
            raw = response.read()
        json.loads(raw)  # Do not retain HTML or incomplete error pages as a catalog.
        with path.open('xb') as stream:
            stream.write(raw)
    raw = path.read_bytes()
    return json.loads(raw), {'url': url, 'sha256': sha256(raw).hexdigest(), 'filename': name}


def date_utc(value):
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return parsed.astimezone(timezone.utc) if parsed.tzinfo else None
    except (AttributeError, TypeError, ValueError):
        return None


def filing_records(cik, data, ref):
    keys = ('form', 'accessionNumber', 'filingDate', 'reportDate', 'acceptanceDateTime', 'primaryDocument')
    if not all(isinstance(data.get(key), list) for key in keys):
        raise ValueError('Missing filing metadata columns')
    if len({len(data[key]) for key in keys}) != 1:
        raise ValueError('Mismatched filing metadata columns')
    rows = []
    for i, form in enumerate(data['form']):
        if form not in ('10-Q', '10-K'):
            continue
        accepted = date_utc(data['acceptanceDateTime'][i])
        filed, period, accession, document = (data[k][i] for k in ('filingDate', 'reportDate', 'accessionNumber', 'primaryDocument'))
        if (not accepted or accepted > CUTOFF or not isinstance(filed, str) or not isinstance(period, str)
                or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', filed)
                or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', period)
                or filed > '2022-06-30' or not '2017-01-01' <= period <= '2022-06-30'):
            continue
        if not re.fullmatch(r'\d{10}-\d{2}-\d{6}', accession) or not re.fullmatch(r'[A-Za-z0-9._-]+', document):
            raise ValueError('Unexpected filing accession or primary document')
        rows.append({'accession': accession, 'form': form, 'filedAt': filed,
                     'acceptedAt': accepted.isoformat().replace('+00:00', 'Z'), 'periodEnd': period,
                     'primaryDocument': document, 'catalogSha256': ref['sha256'], 'catalogFilename': ref['filename'],
                     'filingUrl': f"https://www.sec.gov/Archives/edgar/data/{int(cik)}/{accession.replace('-', '')}/{document}"})
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--catalogs', type=Path, required=True)
    parser.add_argument('--candidates', type=Path, required=True)
    parser.add_argument('--prior-formation', type=Path, required=True)
    parser.add_argument('--fetch', action='store_true')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.fetch:
        args.catalogs.mkdir(mode=0o700, exist_ok=True)
    candidate = json.loads(checked(args.candidates, CANDIDATES_SHA))
    regbytes = REGISTRY.read_bytes()
    manifest_digest = json.loads(regbytes)['formations']['SPY']['manifestSha256']
    manifest = json.loads(checked(args.prior_formation / "manifest.json", manifest_digest))
    if manifest['decisionAt'][:10] != '2020-06-30':
        raise ValueError('Unexpected prior formation')
    prior = [json.loads(line) for line in checked(args.prior_formation / 'decisions.jsonl', manifest['artifacts']['decisions.jsonl']).splitlines()]
    indexed = {row['securityId']: row for row in prior}
    if len(indexed) != len(prior):
        raise ValueError('Duplicate prior decision class')
    candidates = candidate['rows'][:100]
    if len(candidates) != 100 or len({row['securityId'] for row in candidates}) != 100:
        raise ValueError('Unexpected candidate universe')
    ciks = {indexed[row['securityId']]['issuerId'] for row in candidates if row['securityId'] in indexed
            and indexed[row['securityId']].get('issuerId') and re.fullmatch(r'\d{10}', indexed[row['securityId']]['issuerId'])}
    metadata, failures, all_refs = {}, {}, {}
    for index, cik in enumerate(sorted(ciks), 1):
        try:
            data, ref = read_catalog(args.catalogs, 'CIK' + cik + '.json', args.fetch)
            if str(data.get('cik', '')).zfill(10) != cik:
                raise ValueError('SEC catalog CIK mismatch')
            all_refs[ref['filename']] = ref
            eligible = filing_records(cik, data['filings']['recent'], ref)
            older = data['filings'].get('files', [])
            for item in older:
                if item['filingFrom'] <= '2022-06-30' and item['filingTo'] >= '2017-01-01':
                    old, oldref = read_catalog(args.catalogs, item['name'], args.fetch)
                    all_refs[oldref['filename']] = oldref
                    eligible.extend(filing_records(cik, old, oldref))
            eligible.sort(key=lambda x: (x['periodEnd'], x['acceptedAt']), reverse=True)
            seen = set()
            dedup = []
            for filing in eligible:
                if filing['accession'] not in seen:
                    seen.add(filing['accession'])
                    dedup.append(filing)
            latest = dedup[0] if dedup else None
            annual = next((row for row in dedup if row['form'] == '10-K'), None)
            metadata[cik] = {'selectedFiling': latest, 'annualFiling': annual, 'eligibleFilings': dedup,
                             'currentCatalogTickers': data.get('tickers', []), 'catalogSources': [ref]}
        except Exception as error:
            failures[cik] = f'{type(error).__name__}: {error}'
        if index % 20 == 0:
            print(f'Catalogs checked: {index}/{len(ciks)}', file=sys.stderr, flush=True)
    rows = []
    for rank, row in enumerate(candidates, 1):
        security = row['securityId']
        old = indexed.get(security)
        cik = old.get('issuerId') if old else None
        if not isinstance(cik, str) or not re.fullmatch(r'\d{10}', cik):
            cik = None
        m = metadata.get(cik, {}) if cik else {}
        prior_ticker = old.get('ticker') if old else None
        current_tickers = m.get('currentCatalogTickers', [])
        rows.append({'rank': rank, 'securityId': security, 'issuerId': cik,
                     'issuerIdBasis': 'exact same ISIN in 2020 frozen decision; historical lead requiring 2022 issuer/class confirmation' if cik else 'unresolved',
                     'formationClose': float(row['juneSpyMark']) if row['juneMarksAgree'] else None,
                     'priorTicker': prior_ticker, 'priorFormationDecisionStatus': old.get('reason') if old else 'missing-prior-security',
                     'currentCatalogTickers': current_tickers,
                     'tickerRisk': 'missing-prior-ticker' if cik and not prior_ticker else
                                   'historical-ticker-not-in-current-catalog' if prior_ticker and current_tickers and prior_ticker not in current_tickers else
                                   'current-ticker-not-evidence-of-2022-ticker',
                     'classRisk': 'SEC catalog is issuer-level and does not prove 2022 original class continuity',
                     'selectedFiling': m.get('selectedFiling'), 'annualFiling': m.get('annualFiling'),
                     'eligibleFilings': m.get('eligibleFilings', []), 'catalogError': failures.get(cik) if cik else None})
    packet = {'schemaVersion': 1, 'role': 'formation-only-historical-issuer-leads-not-class-proof',
              'formationAt': '2022-06-30T20:00:00Z', 'candidateSha256': CANDIDATES_SHA,
              'priorFormationManifestSha256': manifest_digest, 'priorFormationDecisionsSha256': manifest['artifacts']['decisions.jsonl'],
              'secUserAgent': CONTACT, 'catalogs': sorted(all_refs.values(), key=lambda x: x['filename']), 'rows': rows,
              'limitations': ['A 2020 ISIN-to-CIK mapping is a historical lead; SEC issuer catalogs alone do not establish the 2022 class or ticker.',
                              'Only unamended 10-K/10-Q accepted by the formation close and with a report period not after formation are listed.',
                              'Submissions metadata supplies filing identity and timing, not 2022 financial values, profitability or market capitalization.']}
    raw = (json.dumps(packet, indent=2, sort_keys=True) + '\n').encode()
    with args.output.open('xb') as out:
        out.write(raw)
    print(json.dumps({'output': str(args.output), 'sha256': sha256(raw).hexdigest(), 'candidates': len(rows),
                      'classesWithHistoricalCikLead': sum(r['issuerId'] is not None for r in rows),
                      'distinctCiks': len(ciks), 'catalogsConfirmed': len(metadata), 'catalogFailures': len(failures),
                      'classesWithEligibleFiling': sum(r['selectedFiling'] is not None for r in rows),
                      'classesWithEligibleAnnual': sum(r['annualFiling'] is not None for r in rows),
                      'classesMissingPriorTicker': sum(r['tickerRisk']=='missing-prior-ticker' for r in rows),
                      'classesPriorTickerNotCurrent': sum(r['tickerRisk']=='historical-ticker-not-in-current-catalog' for r in rows)}))


if __name__ == '__main__':
    main()
