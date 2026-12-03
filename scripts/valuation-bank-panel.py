"""Build a historical bank panel using the same strict financial inputs as publication.

Input files are public SEC company facts and Yahoo chart captures named
TICKER-facts.json and TICKER-price.json. This is a small development sample,
not an independent or survivorship-free backtest.
"""
import datetime
import importlib.util
import json
from pathlib import Path
import sys

source = Path(__file__).with_name('valuation-bank-packet.py')
spec = importlib.util.spec_from_file_location('bank_packet', source)
bank = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bank)

root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path('.valuation-backtest/bank-largecap-public')
ciks = {'JPM': '0000019617', 'BAC': '0000070858', 'WFC': '0000072971',
        'C': '0000831001', 'USB': '0000036104'}
rows = []
rejected = []
for ticker, cik in ciks.items():
    facts = json.loads((root / f'{ticker}-facts.json').read_text())['facts']
    tags = facts['us-gaap']
    chart = json.loads((root / f'{ticker}-price.json').read_text())['chart']['result'][0]
    quotes = {datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).date().isoformat(): close
              for ts, close in zip(chart['timestamp'], chart['indicators']['quote'][0]['close'])
              if isinstance(close, (int, float)) and close > 0}

    def close_on(date):
        day = max((day for day in quotes if day <= date), default=None)
        if day is None or (datetime.date.fromisoformat(date) - datetime.date.fromisoformat(day)).days > 4:
            return None
        return {'date': day, 'close': quotes[day]}

    for year in range(2015, 2022):
        formation = close_on(f'{year}-06-30')
        outcome = close_on(f'{year + 5}-06-30')
        if not formation or not outcome:
            rejected.append([ticker, str(year), 'market close unavailable'])
            continue
        session = formation['date']
        annual_candidates = {}
        for item in tags.get('NetIncomeLossAvailableToCommonStockholdersBasic', {}).get('units', {}).get('USD', []):
            period, start, filed = item.get('end', ''), item.get('start', ''), item.get('filed', '')
            if item.get('form') != '10-K' or not period.endswith('-12-31') or start != period[:4] + '-01-01' or filed >= session:
                continue
            previous = annual_candidates.get(period)
            if previous is None or (filed, item['accn']) < (previous['filed'], previous['accession']):
                annual_candidates[period] = {'period': period, 'accession': item['accn'], 'filed': filed}
        annuals = sorted(annual_candidates.values(), key=lambda row: row['period'], reverse=True)[:4]
        try:
            if len(annuals) < 4 or any(int(a['period'][:4]) - int(b['period'][:4]) != 1
                                       for a, b in zip(annuals, annuals[1:])):
                raise bank.Unavailable('four consecutive annual earnings filings unavailable')
            equity = [bank.tangible_equity(tags, item['accession'], item['period'])[0] for item in annuals]
            current = annuals[0]
            shares = bank.fact(tags, ['CommonStockSharesOutstanding'], 'shares', current['accession'], current['period'])
            share_date = current['period']
            if shares is None:
                candidates = [item for item in facts.get('dei', {}).get('EntityCommonStockSharesOutstanding', {}).get('units', {}).get('shares', [])
                              if item.get('accn') == current['accession'] and current['period'] <= item.get('end', '') < session]
                if candidates:
                    latest = max(candidates, key=lambda item: item['end'])
                    shares = {'value': latest['val'], 'tag': 'EntityCommonStockSharesOutstanding'}
                    share_date = latest['end']
            if not shares or shares['value'] <= 0:
                raise bank.Unavailable('share count unavailable')
            for split in chart.get('events', {}).get('splits', {}).values():
                day = datetime.datetime.fromtimestamp(split['date'], datetime.timezone.utc).date().isoformat()
                if share_date < day <= outcome['date']:
                    raise bank.Unavailable('split requires share basis reconciliation')
            returns = []
            for index, filing in enumerate(annuals[:3]):
                income = bank.fact(tags, bank.EARNINGS, 'USD', filing['accession'], filing['period'], filing['period'][:4] + '-01-01')
                if income is None:
                    raise bank.Unavailable('annual earnings unavailable')
                returns.append(income['value'] / ((equity[index] + equity[index + 1]) / 2))
            rows.append({'ticker': ticker, 'cik': cik, 'formation': formation, 'outcome': outcome,
                         'financialPeriod': current['period'], 'financialFiled': current['filed'],
                         'accession': current['accession'], 'tangibleBookPerShare': equity[0] / shares['value'],
                         'normalizedReturnOnTangibleEquity': sum(returns) / len(returns), 'payoutRatio': 0.45,
                         'annualFilings': annuals, 'annualReturns': returns, 'shareCount': shares, 'shareDate': share_date})
        except bank.Unavailable as error:
            rejected.append([ticker, session, str(error)])

out = {'scope': 'Five surviving large US banks, annual June formations 2015-2021. Strict tagged tangible-equity and three-year average return inputs match the current bank method. SEC filings predate formation. Yahoo closes exclude dividends. Companies and periods overlap, and the sample excludes delisted companies. No independent corporate-action reconciliation.',
       'source': 'SEC Company Facts and Yahoo Finance chart', 'rows': rows, 'excluded': rejected}
(root / 'panel.json').write_text(json.dumps(out, indent=2) + '\n')
print(f"Built {len(rows)} observations, excluded {len(rejected)}.")
