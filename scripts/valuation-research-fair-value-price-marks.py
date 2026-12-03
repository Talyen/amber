"""Qualify source marks on registered large-cap development cohorts."""
import argparse
from collections import defaultdict
from decimal import Decimal
from hashlib import sha256
import json
import math
from pathlib import Path
import runpy
from xml.etree import ElementTree

RESEARCH = Path(__file__).resolve().parent.parent / 'research' / 'valuation'
REGISTRATION = RESEARCH / 'fair-value-cross-formation-registration.json'
TAIL_REGISTRATION = RESEARCH / 'fair-value-five-year-tail-registration.json'
JUNE_2022_REGISTRATION = RESEARCH / 'fair-value-june-2022-price-registration.json'
JUNE_2022_EXPANDED_REGISTRATION = RESEARCH / 'fair-value-june-2022-expanded-price-registration.json'


def checked(path, digest):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError(f'Unexpected digest for {path}.')
    return raw


def qualify(cohort, forecast_path, object_dir, registration_path=REGISTRATION):
    registration_bytes = registration_path.read_bytes()
    study = json.loads(registration_bytes)['cohorts'][cohort]
    packet = json.loads(checked(forecast_path, study['forecastSha256']))
    formation, through = study['formationDate'], study['terminalDate']
    if packet['formation'][:10] != formation or packet['formationSha256'] != study['formationManifestSha256']:
        raise ValueError('The forecast does not match the registered formation.')
    cta = runpy.run_path(str(Path(__file__).with_name('valuation-research-cta-price-screen.py')))
    sources = study['sources']

    def fund(source, period):
        digest = source['sha256']
        path = object_dir / digest
        raw = checked(path, digest)
        root = ElementTree.fromstring(raw)
        if root.findtext('.//{*}seriesId') != source['seriesId']:
            raise ValueError(f'Unexpected fund series in {digest}.')
        return cta['fund_marks'](path, period, source['filer'])

    def exchange_marks(source, day):
        path = object_dir / source['sha256']
        checked(path, source['sha256'])
        collected = cta['primary_participant_closes'](path, day)
        if collected['sourceSha256'] != source['rawSha256']:
            raise ValueError('The official market close did not replay.')
        return collected['quotes']

    initial = fund(sources['formation'], formation)
    formation_control = sources.get('formationCheck')
    if formation_control and formation_control['filer'] == sources['formation']['filer']:
        raise ValueError('Formation marks must come from independent registrants.')
    initial_check = fund(formation_control, formation) if formation_control else None
    formation_official = sources.get('officialFormationClose')
    formation_market = exchange_marks(formation_official, formation) if formation_official else {}
    first, second = sources['terminal']
    if first['filer'] == second['filer'] or first['sha256'] == second['sha256']:
        raise ValueError('The terminal marks need independent registrants.')
    primary = fund(first, study['terminalReportPeriod'])
    independent = fund(second, study['terminalReportPeriod'])
    official = sources.get('officialTerminalClose')
    market = exchange_marks(official, through) if official else {}
    counts = defaultdict(list)
    rows = []
    total_cap = math.fsum(row['marketCap'] for row in packet['roster'])
    for row in packet['roster']:
        security_id, cap = row['securityId'], row['marketCap']
        frozen = Decimal(str(row['formationClose']))
        if initial.get(security_id) != frozen or (initial_check is not None and initial_check.get(security_id) != frozen):
            counts['formationMarkUnavailableOrDifferent'].append(cap)
            continue
        initial_exchange = formation_market.get(row['ticker'])
        if initial_exchange and Decimal(initial_exchange['close']) != frozen:
            counts['formationExchangeConflict'].append(cap)
            continue
        end = primary.get(security_id)
        if end is None or independent.get(security_id) != end:
            counts['terminalClassMarksMissingOrDifferent'].append(cap)
            continue
        exchange = market.get(row['ticker'])
        if exchange and Decimal(exchange['close']) != end:
            counts['terminalExchangeConflict'].append(cap)
            continue
        counts['withExchangeConfirmation' if exchange else 'withTwoFundMarks'].append(cap)
        row_marks = {'securityId': security_id, 'formationClose': float(frozen), 'terminalClose': float(end),
                     'formationSourceSha256': sources['formation']['sha256'],
                     'terminalSourceSha256': first['sha256'],
                     'terminalCheckSha256': official['sha256'] if exchange else second['sha256']}
        if formation_control:
            row_marks['formationCheckSha256'] = formation_control['sha256']
        if initial_exchange:
            row_marks['formationExchangeSha256'] = formation_official['sha256']
        rows.append(row_marks)
    summary = {'eligibleIssuers': len(packet['roster']), 'qualifiedPriceMarks': len(rows),
               'dispositions': {status: {'issuers': len(caps), 'formationCapShare': math.fsum(caps) / total_cap}
                                for status, caps in counts.items()}}
    return {
        'schemaVersion': 1, 'scope': 'development-qualified-price-marks',
        'formationDate': formation, 'terminalDate': through,
        'registrationSha256': sha256(registration_bytes).hexdigest(), 'forecastSha256': study['forecastSha256'],
        'terminalReportPeriod': study['terminalReportPeriod'], 'sourceReferences': sources,
        'summary': summary, 'rows': rows,
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cohort', choices=('2020q3', '2021q1', '2022q2'))
    parser.add_argument('forecast', type=Path)
    parser.add_argument('source_objects', type=Path)
    parser.add_argument('output', type=Path)
    versions = parser.add_mutually_exclusive_group()
    versions.add_argument('--five-year-tail', action='store_true', help='use the separately registered five-year price sources')
    versions.add_argument('--expanded-june-2022', action='store_true', help='use the expanded June 2022 formation')
    args = parser.parse_args()
    if args.cohort == '2022q2' and args.five_year_tail:
        parser.error('The June 2022 registration covers three years.')
    if args.expanded_june_2022 and args.cohort != '2022q2':
        parser.error('The expanded formation is available for June 2022.')
    registry = REGISTRATION
    if args.five_year_tail:
        registry = TAIL_REGISTRATION
    elif args.expanded_june_2022:
        registry = JUNE_2022_EXPANDED_REGISTRATION
    elif args.cohort == '2022q2':
        registry = JUNE_2022_REGISTRATION
    packet = qualify(args.cohort, args.forecast, args.source_objects, registry)
    raw = (json.dumps(packet, indent=2, sort_keys=True) + '\n').encode()
    with args.output.open('xb') as stream:
        stream.write(raw)
    print(json.dumps({'cohort': args.cohort, 'sha256': sha256(raw).hexdigest(), **packet['summary']}))
