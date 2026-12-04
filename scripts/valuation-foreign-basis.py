"""Verify foreign listed-share basis and convert reported amounts to USD."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
import gzip
import hashlib
import html
import json
import math
from pathlib import Path
import re
import runpy
from urllib.error import HTTPError

SCRIPTS = Path(__file__).resolve().parent
PUBLIC = runpy.run_path(str(SCRIPTS / 'valuation-research-company-public-packet.py'))
NUMBERS = {'one': 1, 'two': 2, 'three': 3, 'four': 4, 'five': 5, 'six': 6, 'eight': 8, 'ten': 10}


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def latest_annual(catalog, cutoff):
    recent = catalog['filings']['recent']
    candidates = []
    for i, form in enumerate(recent['form']):
        if form not in ('20-F', '40-F') or not recent['acceptanceDateTime'][i]:
            continue
        accepted = datetime.fromisoformat(recent['acceptanceDateTime'][i].replace('Z', '+00:00'))
        if accepted >= cutoff:
            continue
        candidates.append({'accession': recent['accessionNumber'][i], 'acceptedAt': accepted.isoformat(),
                           'document': recent['primaryDocument'][i], 'periodEnd': recent['reportDate'][i]})
    return max(candidates, key=lambda item: item['acceptedAt']) if candidates else None


def latest_voting_report(catalog, cutoff, formation):
    recent = catalog['filings']['recent']
    candidates = []
    for i, form in enumerate(recent['form']):
        if form != '6-K' or not re.search(r'\btotal\s+voting\s+rights\b', recent['primaryDocDescription'][i], re.I):
            continue
        timestamp = recent['acceptanceDateTime'][i]
        if not timestamp:
            continue
        accepted = datetime.fromisoformat(timestamp.replace('Z', '+00:00'))
        filed = recent['filingDate'][i]
        if accepted >= cutoff or not 0 <= (date.fromisoformat(formation) - date.fromisoformat(filed)).days <= 125:
            continue
        candidates.append({'accession': recent['accessionNumber'][i], 'acceptedAt': accepted.isoformat(),
                           'document': recent['primaryDocument'][i], 'filed': filed})
    return max(candidates, key=lambda item: item['acceptedAt']) if candidates else None


def voting_rights(raw, formation):
    text = html.unescape(re.sub(r'<[^>]*>', ' ', raw.decode('utf-8', errors='replace')))
    text = re.sub(r'[\s\u200b\ufeff]+', ' ', text)
    issued = re.search(r'issued\s+share\s+capital\s+as\s+at\s+(\d{1,2}\s+[A-Za-z]+\s+\d{4})\s+'
                       r'consisted\s+of\s+([\d,]+)\s+shares\b.{0,120}?ordinary\s+shares\b', text, re.I)
    if not issued:
        return None
    following = text[issued.end():issued.end() + 500]
    treasury = re.search(r'of\s+which\s+([\d,]+)\s+ordinary\s+shares\s+were\s+held\s+in\s+treasury', following, re.I)
    rights = re.search(r'total\s+number\s+of\s+voting\s+rights\s+in\s+the\s+company\s+is\s+([\d,]+)', following, re.I)
    if not treasury or not rights:
        return None
    try:
        measured = datetime.strptime(issued.group(1), '%d %B %Y').date()
        outstanding, treasury_count, voting_count = (int(item.replace(',', '')) for item in
                                                      (issued.group(2), treasury.group(1), rights.group(1)))
    except ValueError:
        return None
    if not 0 <= (date.fromisoformat(formation) - measured).days <= 125 or outstanding != treasury_count + voting_count:
        return None
    return {'date': measured.isoformat(), 'issuedOrdinaryShares': outstanding,
            'treasuryShares': treasury_count, 'votingShares': voting_count}


def cover_ratio(raw, ticker, exchange):
    """Read the listed security and its underlying shares from the annual filing cover."""
    text = html.unescape(re.sub(r'<[^>]*>', ' ', raw.decode('utf-8', errors='replace')))
    text = re.sub(r'[\s\u200b\ufeff]+', ' ', text)
    match = re.search(r'\bTrading\s+symbol(?:s)?\b', text, re.I)
    if not match:
        return None
    body = text[match.end():match.end() + 12000]
    end = re.search(r'Securities registered or to be registered pursuant to (?:section\s+)?12\s*\(g\)', body, re.I)
    if end:
        body = body[:end.start()]
    symbol = re.compile(r'(?<![A-Za-z0-9])' + re.escape(ticker) + r'(?![A-Za-z0-9/])', re.I)
    ratios = set()
    for position in symbol.finditer(body):
        prior = body[max(0, position.start() - 300):position.start()]
        after = body[position.end():position.end() + 90]
        if exchange == 'Nasdaq':
            venue = re.search(r'\b(?:Nasdaq|NASDAQ)\b', after, re.I)
        else:
            venue = re.search(r'\b(?:New York Stock Exchange|NYSE)\b', after, re.I)
        if not venue:
            continue
        # Limit the security description to the nearest previous venue or the
        # beginning of the cover table, so listed debt cannot inherit a share title.
        venue_end = list(re.finditer(r'\b(?:New York Stock Exchange|NASDAQ(?: Stock Market LLC| Global Select Market)?)\b', prior, re.I))
        description = prior[venue_end[-1].end():] if venue_end else prior
        if re.search(r'\b(?:notes?|bonds?|debentures?|preferred|convertible)\b', description, re.I):
            continue
        ads = re.search(r'American\s+Depositar(?:y|ies)\s+(?:Shares?|Receipts?)\b(.{0,200})$', description, re.I)
        if ads:
            ratio = re.search(r'(?:each\s+)?represent(?:s|ing)\s+(?:approximately\s+)?(one|two|three|four|five|six|eight|ten|\d+(?:\.\d+)?)\s+(?:class\s+[a-z]\s+)?(?:ordinary|common|[a-z])\s+shares?\b', ads.group(1), re.I)
            if not ratio:
                continue
            word = ratio.group(1).lower()
            ratios.add(NUMBERS[word] if word in NUMBERS else float(word))
        elif re.search(r'\b(?:ordinary|common)\s+shares?\b', description, re.I):
            ratios.add(1)
    # Some covers list the underlying common stock and explain in a footnote
    # that only its American depositary shares trade on the exchange.
    footnote = r'not for trading.{0,160}listing on the New York Stock Exchange.{0,60}American Depositary Shares'
    if ratios == {1} and re.search(footnote, text[match.end():match.end() + 12000], re.I):
        declared = re.findall(r'each ADS represents (\w+)\s*\((\d+)\) common shares', text, re.I)
        if exchange != 'NYSE' or not declared or any(NUMBERS.get(word.lower()) != int(n) for word, n in declared):
            return None
        verified = {int(n) for _, n in declared}
        return verified.pop() if len(verified) == 1 else None
    if len(ratios) == 1:
        return ratios.pop()
    if ratios or re.search(r'American\s+Depositar(?:y|ies)\s+(?:Shares?|Receipts?)', body, re.I):
        return None
    venue_name = r'(?:NASDAQ|Nasdaq Stock Market)' if exchange == 'Nasdaq' else r'(?:NYSE|New York Stock Exchange)'
    unassigned = re.search(r'\bordinary\s+shares?\b.{0,120}\b' + venue_name + r'\b', body, re.I)
    direct = re.search(r'\bordinary\s+shares?\s+(?:are|is)\s+(?:traded|listed)\s+on\s+(?:the\s+)?' +
                       venue_name + r'\b', text, re.I)
    symbol_text = re.search(r'\btrading\s+symbol\s+is\s+.{0,5}\b' + re.escape(ticker) +
                            r'\b.{0,5}\bin\s+each\s+of\s+.{0,80}\bmarkets?\s+for\s+trading\b', text, re.I)
    return 1 if unassigned and direct and symbol_text else None


def checked(packet, manifest, name):
    entry = manifest['files'].get(name)
    if not entry or entry.get('unavailable') or not entry.get('sha256'):
        return None, None
    raw = gzip.decompress((Path(packet) / 'public' / name).read_bytes())
    if sha(raw) != entry['sha256']:
        raise ValueError('Foreign evidence changed: ' + name)
    return raw, entry


def fx_rate(document, currency, formation):
    result = document.get('chart', {}).get('result') or []
    if len(result) != 1:
        return None
    chart = result[0]
    meta = chart.get('meta', {})
    if meta.get('symbol') != currency + 'USD=X' or meta.get('currency') != 'USD' or meta.get('instrumentType') != 'CURRENCY':
        return None
    quotes = chart.get('indicators', {}).get('quote', [{}])[0].get('close', [])
    # Daily FX closes end after the stock-market cutoff. The previous date is
    # the latest complete observation available at the valuation cutoff.
    latest = date.fromisoformat(formation) - timedelta(days=1)
    valid = []
    for stamp, close in zip(chart.get('timestamp', []), quotes):
        day = datetime.fromtimestamp(stamp, timezone.utc).date()
        if latest - timedelta(days=5) <= day <= latest and isinstance(close, (int, float)) and math.isfinite(close) and close > 0:
            valid.append((day, float(close)))
    return max(valid) if valid else None


def capture_foreign_basis(packet):
    packet = Path(packet)
    public = packet / 'public'
    universe = json.loads((packet / 'universe.json').read_text())
    cutoff = datetime.fromisoformat(universe['cutoffUtc'])
    manifest_file = public / 'capture.json'
    manifest = json.loads(manifest_file.read_text())
    roster = json.loads((packet / 'roster.json').read_text())
    sources = PUBLIC['PublicSources']()
    candidates = []
    currencies = set()
    for row in roster:
        catalog_raw, _ = checked(packet, manifest, f"catalogs/{row['cik']}.json.gz")
        facts_raw, _ = checked(packet, manifest, f"facts/{row['cik']}.json.gz")
        if not catalog_raw or not facts_raw:
            continue
        catalog = json.loads(catalog_raw)
        annual = latest_annual(catalog, cutoff)
        if not annual:
            continue
        facts = json.loads(facts_raw)
        for namespace in ('us-gaap', 'ifrs-full'):
            tree = facts.get('facts', {}).get(namespace, {})
            for tag in ('OperatingIncomeLoss', 'ProfitLossFromOperatingActivities', 'Revenue',
                        'RevenueFromContractWithCustomerExcludingAssessedTax'):
                currencies.update(unit for unit in tree.get(tag, {}).get('units', {})
                                  if len(unit) == 3 and unit.isascii() and unit.isupper())
        candidates.append((row, annual,
                           latest_voting_report(catalog, cutoff, universe['formation'])))
    (public / 'foreign-covers').mkdir(exist_ok=True)
    (public / 'foreign-fx').mkdir(exist_ok=True)
    (public / 'foreign-voting').mkdir(exist_ok=True)

    def capture(candidate):
        row, filing, kind = candidate
        name = f"{kind}/{row['cik']}.html.gz"
        document = filing['document']
        if not re.fullmatch(r'[A-Za-z0-9_.-]+\.html?', document) or not re.fullmatch(r'\d{10}-\d{2}-\d{6}', filing['accession']):
            return name, {'unavailable': 'unsupported-document'}
        url = f"https://www.sec.gov/Archives/edgar/data/{int(row['cik'])}/{filing['accession'].replace('-', '')}/{document}"
        existing = manifest['files'].get(name)
        if existing and existing.get('url') == url and existing.get('sha256') and (public / name).is_file():
            if sha(gzip.decompress((public / name).read_bytes())) == existing['sha256']:
                return name, existing
        try:
            raw = sources.get_bytes(url, True, accept='text/html')
        except HTTPError as error:
            if error.code not in (404, 410):
                raise
            return name, {'url': url, 'unavailable': f'http-{error.code}'}
        (public / name).write_bytes(gzip.compress(raw, mtime=0))
        return name, {'url': url, 'sha256': sha(raw), 'accession': filing['accession']}

    jobs = [(row, annual, 'foreign-covers') for row, annual, _ in candidates]
    jobs.extend((row, voting, 'foreign-voting') for row, _, voting in candidates if voting)
    with ThreadPoolExecutor(max_workers=4) as pool:
        for name, entry in pool.map(capture, jobs):
            manifest['files'][name] = entry
    for currency in sorted(currencies - {'USD'}):
        name = f'foreign-fx/{currency}.json.gz'
        end = datetime.combine(date.fromisoformat(universe['formation']) + timedelta(days=1), datetime.min.time(), timezone.utc)
        start = end - timedelta(days=14)
        url = PUBLIC['MARKET'] + currency + f"USD%3DX?period1={int(start.timestamp())}&period2={int(end.timestamp())}&interval=1d"
        try:
            raw, _ = sources.get(url, False)
        except HTTPError as error:
            if error.code not in (404, 410):
                raise
            manifest['files'][name] = {'url': url, 'unavailable': f'http-{error.code}'}
            continue
        (public / name).write_bytes(gzip.compress(raw, mtime=0))
        manifest['files'][name] = {'url': url, 'sha256': sha(raw)}
    current_manifest = json.loads(manifest_file.read_text())
    current_manifest['files'].update({name: entry for name, entry in manifest['files'].items()
                                      if name.startswith(('foreign-covers/', 'foreign-fx/', 'foreign-voting/'))})
    manifest_file.write_text(json.dumps(current_manifest, indent=2) + '\n')
    return len(candidates)


def normalize_foreign_basis(packet, manifest, row, catalog, statement, formation):
    # Pick the latest cover known by the formation cutoff, independent of the
    # statement's publication date.
    universe = json.loads((Path(packet) / 'universe.json').read_text())
    if universe.get('formation') != formation:
        raise ValueError('Foreign share evidence has a different formation session.')
    cutoff = datetime.fromisoformat(universe['cutoffUtc'].replace('Z', '+00:00'))
    if cutoff.tzinfo is None:
        raise ValueError('Foreign share evidence requires a timezone-aware cutoff.')
    annual = latest_annual(catalog, cutoff)
    if not annual:
        return None
    raw, cover = checked(packet, manifest, f"foreign-covers/{row['cik']}.html.gz")
    if not raw or cover.get('accession') != annual['accession']:
        return None
    ratio = cover_ratio(raw, row['ticker'], row['exchange'])
    if not ratio or ratio <= 0:
        return None
    ratio_change = None
    split_file = SCRIPTS.parent / 'src/data/verified-share-splits.json'
    for event in json.loads(split_file.read_text()):
        if (event['ticker'] != row['ticker'] or event['issuerId'] != row['cik'] or
                formation < event['effective'] or 'newOrdinaryPerListedShare' not in event):
            continue
        old_ratio = event['previousOrdinaryPerListedShare']
        new_ratio = event['newOrdinaryPerListedShare']
        if ratio not in (old_ratio, new_ratio):
            return None
        ratio = new_ratio
        ratio_change = {key: event[key] for key in ('effective', 'source',
                        'previousOrdinaryPerListedShare', 'newOrdinaryPerListedShare')}
    currency = statement['currency']
    rate = 1.0
    fx_source = None
    if currency != 'USD':
        fx_raw, fx = checked(packet, manifest, f'foreign-fx/{currency}.json.gz')
        if not fx_raw:
            return None
        observation = fx_rate(json.loads(fx_raw), currency, formation)
        if not observation:
            return None
        day, rate = observation
        fx_source = {'currency': currency, 'date': day.isoformat(), 'usdPerUnit': rate,
                     'url': fx['url'], 'sha256': fx['sha256']}
    periods = dict(statement['periods'])
    for name in ('current', 'prior'):
        period = dict(periods[name])
        for field in ('revenue', 'operatingIncome'):
            period[field] *= rate
        periods[name] = period
    shares = dict(statement['shares'])
    for name in ('current', 'prior'):
        shares[name] /= ratio
    source = {'shareCover': {'url': cover['url'], 'sha256': cover['sha256'], 'accession': annual['accession'],
                             'underlyingSharesPerListedShare': ratio},
              **({'shareRatioChange': ratio_change} if ratio_change else {}),
              **({'exchangeRate': fx_source} if fx_source else {})}
    return {'periods': periods, 'shares': shares, 'net': statement['net'] * rate, 'source': source}


def reconcile_adr_capitalization(packet, manifest, row, catalog, share_cover, listed_shares, price, formation):
    """Explain an indexed cap calculated using ordinary shares and an ADR price."""
    ratio = share_cover.get('underlyingSharesPerListedShare')
    indexed_cap = row.get('universeMarketCapUsdMillions')
    if (not isinstance(ratio, (int, float)) or not math.isfinite(ratio) or ratio <= 0 or ratio == 1
            or not isinstance(indexed_cap, (int, float)) or not math.isfinite(indexed_cap) or indexed_cap <= 0
            or not isinstance(listed_shares, (int, float)) or not math.isfinite(listed_shares) or listed_shares <= 0
            or not isinstance(price, (int, float)) or not math.isfinite(price) or price <= 0):
        return None
    universe = json.loads((Path(packet) / 'universe.json').read_text())
    if universe.get('formation') != formation:
        raise ValueError('Foreign share evidence has a different formation session.')
    cutoff = datetime.fromisoformat(universe['cutoffUtc'].replace('Z', '+00:00'))
    if cutoff.tzinfo is None:
        raise ValueError('Foreign share evidence requires a timezone-aware cutoff.')
    filing = latest_voting_report(catalog, cutoff, formation)
    if not filing:
        return None
    raw, entry = checked(packet, manifest, f"foreign-voting/{row['cik']}.html.gz")
    if not raw or entry.get('accession') != filing['accession']:
        return None
    evidence = voting_rights(raw, formation)
    if not evidence:
        return None
    issued = evidence['issuedOrdinaryShares']
    voting = evidence['votingShares']
    if not (0.98 <= price * issued / (indexed_cap * 1_000_000) <= 1.02
            and 0.9 <= listed_shares * ratio / voting <= 1.1
            and 0.9 <= price * listed_shares / ((indexed_cap / ratio) * 1_000_000) <= 1.1):
        return None
    return {'indexedCapitalizationUsdMillions': indexed_cap,
            'reconciledCapitalizationUsdMillions': price * listed_shares / 1_000_000,
            'underlyingSharesPerListedShare': ratio, 'quotedPriceUsd': price, 'quoteDate': formation,
            'votingRightsFiling': {**evidence, 'url': entry['url'], 'sha256': entry['sha256'],
                                   'accession': filing['accession'], 'acceptedAt': filing['acceptedAt']}}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('packet', type=Path)
    args = parser.parse_args()
    print(f"Captured foreign share and currency evidence for {capture_foreign_basis(args.packet)} companies.")
