"""Archive and validate original 2022 SEC instance covers for formation candidates."""
import argparse
from collections import Counter
from datetime import datetime
import gzip
import importlib.util
from hashlib import sha256
import json
from pathlib import Path
import re
from zoneinfo import ZoneInfo
from time import monotonic, sleep
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from xml.etree.ElementTree import ParseError

from valuation_research_share_cover import verify_share_cover


def digest(raw):
    return sha256(raw).hexdigest()


def collect(directory, mode, debt_validator=None, expected_validator_sha=None):
    debt_check = None
    if debt_validator is not None:
        source = debt_validator.read_bytes()
        if digest(source) != expected_validator_sha:
            raise ValueError('Unexpected listed-debt validator digest')
        spec = importlib.util.spec_from_file_location('formation_debt_cover', debt_validator)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        debt_check = module.verify_share_cover
    ledger = json.loads((directory / 'financial-ledger.json').read_bytes())
    receipt = json.loads((directory / 'financial-receipt.json').read_bytes())
    assert digest((directory / 'financial-ledger.json').read_bytes()) == receipt['ledgerSha256']
    target = [r for r in ledger if r['status'] == 'operating-inputs-require-original-cover']
    cover_dir = directory / 'original-covers'
    cover_dir.mkdir(mode=0o700, exist_ok=True)
    results, next_start, blocked = [], 0.0, False
    for row in target:
        cik, ticker, filing = row['issuerId'], row['ticker'], row['selectedFiling']
        source = filing['source']
        url = source.rsplit('.', 1)[0] + '_htm.xml' if source.endswith(('.htm', '.html')) else None
        item = {'securityId': row['securityId'], 'issuerId': cik, 'ticker': ticker,
                'accession': filing['accession'], 'source': url}
        path = cover_dir / f"{cik}-{filing['accession']}.xml.gz"
        if path.exists():
            raw = gzip.decompress(path.read_bytes())
        elif mode == 'replay' or blocked or not url:
            results.append({**item, 'status': 'original-cover-unavailable'})
            continue
        else:
            sleep(max(0.0, next_start - monotonic()))
            next_start = monotonic() + 0.5
            try:
                with urlopen(Request(url, headers={'User-Agent': 'AmberStocks research@amberstocks.com'}), timeout=20) as response:
                    raw = response.read(16 * 1024 * 1024 + 1)
                if not raw or len(raw) > 16 * 1024 * 1024:
                    results.append({**item, 'status': 'empty-or-oversized-original-cover'})
                    continue
            except HTTPError as error:
                if error.code in (403, 429): blocked = True
                results.append({**item, 'status': f'http-{error.code}'})
                continue
            except (OSError, URLError):
                results.append({**item, 'status': 'original-cover-unavailable'})
                continue
            path.write_bytes(gzip.compress(raw, mtime=0))
        try:
            status, period, symbols, venues, shares = verify_share_cover(
                raw, cik, filing['periodEnd'], filing['acceptedAt'], ticker, '', exact_date=True, infer_us_exchange=True)
        except ParseError:
            results.append({**item, 'status': 'invalid-original-instance', 'sourceSha256': digest(raw)})
            continue
        if status != 'verified-single-class-cover' and debt_check and len(venues) == 1:
            result = debt_check(raw, cik, filing['periodEnd'], filing['acceptedAt'], ticker, venues[0],
                                exact_date=True, infer_us_exchange=True, allow_ancillary_debt=True)
            if result[0] == 'verified-single-class-cover':
                status, period, symbols, venues, shares = result
                item['ancillaryDebtValidatorSha256'] = expected_validator_sha
        if status == 'verified-single-class-cover':
            if len(shares) != 1:
                status = 'ambiguous-share-count'
            elif not 2 / 3 <= row['annuals'][-1]['dilutedShares'] * 1_000_000 / shares[0][1] <= 1.5:
                status = 'filing-share-basis-diverges'
        header = None
        if status == 'verified-single-class-cover':
            header_path = cover_dir / f"{cik}-{filing['accession']}.hdr.sgml"
            header_url = source.rsplit('/', 1)[0] + '/' + filing['accession'] + '.hdr.sgml'
            if header_path.exists():
                header = header_path.read_bytes()
            elif mode == 'collect' and not blocked:
                sleep(max(0.0, next_start - monotonic()))
                next_start = monotonic() + 0.5
                try:
                    with urlopen(Request(header_url, headers={'User-Agent': 'AmberStocks research@amberstocks.com'}), timeout=20) as response:
                        header = response.read(128_001)
                    if not header or len(header) > 128_000: header = None
                    else: header_path.write_bytes(header)
                except HTTPError as error:
                    if error.code in (403, 429): blocked = True
                except (OSError, URLError):
                    pass
            if header is None:
                status = 'original-filing-header-unavailable'
            else:
                text = header.decode('latin-1')
                fields = {key: re.findall(fr'<{key}>([^\r\n<]+)', text) for key in
                          ('ACCESSION-NUMBER', 'CIK', 'ASSIGNED-SIC', 'PERIOD', 'ACCEPTANCE-DATETIME')}
                accepted = datetime.fromisoformat(filing['acceptedAt'].replace('Z', '+00:00')).astimezone(ZoneInfo('America/New_York')).strftime('%Y%m%d%H%M%S')
                if (fields['ACCESSION-NUMBER'] != [filing['accession']] or fields['CIK'] != [cik] or
                        fields['PERIOD'] != [filing['periodEnd'].replace('-', '')] or fields['ACCEPTANCE-DATETIME'] != [accepted] or
                        len(fields['ASSIGNED-SIC']) != 1 or not re.fullmatch(r'\d{4}', fields['ASSIGNED-SIC'][0])):
                    status = 'original-filing-header-needs-review'
                else:
                    item.update({'datedSic': int(fields['ASSIGNED-SIC'][0]), 'headerSource': header_url, 'headerSha256': digest(header)})
        results.append({**item, 'status': status, 'sourceSha256': digest(raw), 'periodEnd': period,
                        'filedSymbols': symbols, 'filedVenues': venues, 'shareRecords': shares})
    output = (json.dumps(results, sort_keys=True, separators=(',', ':')) + '\n').encode()
    ledger_path = directory / 'cover-ledger.json'
    if ledger_path.exists():
        if ledger_path.read_bytes() != output: raise ValueError('Cover replay changed the frozen ledger')
    else:
        with ledger_path.open('xb') as stream: stream.write(output)
    print(json.dumps({'targets': len(target), 'status': dict(Counter(r['status'] for r in results)),
                      'ledgerSha256': digest(output), 'suspended': blocked}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('mode', choices=('collect', 'replay'))
    parser.add_argument('--debt-validator', type=Path)
    parser.add_argument('--debt-validator-sha256')
    args = parser.parse_args()
    if bool(args.debt_validator) != bool(args.debt_validator_sha256): parser.error('Supply both debt validator and digest')
    collect(args.directory, args.mode, args.debt_validator, args.debt_validator_sha256)
