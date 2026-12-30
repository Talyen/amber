# Google Sheets True FCF & SBC Dilution Tracker

A copyable Google Sheets setup powered by Amber's keyless CSV screener (`https://amberstocks.com/api/v1/screener?format=csv`). No API keys, add-ons, or Apps Script required.

## Tab 1: `Amber_Screener` (live SEC EDGAR feed)

Paste this formula into cell `A1`:

```gs
=IMPORTDATA("https://amberstocks.com/api/v1/screener?format=csv&limit=50")
```

To pull a focused preset instead, swap the URL:

- **High SBC burden (Hidden Dilution):**
  ```gs
  =IMPORTDATA("https://amberstocks.com/api/v1/screener?format=csv&lens=hidden-dilution&limit=50")
  ```
- **Share-count shrinkers (Buybacks):**
  ```gs
  =IMPORTDATA("https://amberstocks.com/api/v1/screener?format=csv&lens=buyback-cannibals&limit=50")
  ```
- **Cash Machines (True FCF > 20%, low SBC):**
  ```gs
  =IMPORTDATA("https://amberstocks.com/api/v1/screener?format=csv&lens=cash-machines&limit=50")
  ```

## Tab 2: `My_Watchlist` (ticker lookup)

1. Put your tickers in `A2:A` (for example: `NVDA`, `MSFT`, `AAPL`, `CRWD`, `PLTR`).
2. Add headers in `B1:G1`: `Company`, `Sector`, `Market Cap ($M)`, `True FCF Margin (%)`, `SBC % Rev`, `4Y Share Trend (%)`.
3. Paste this into `B2` and fill down. Each row reads that ticker's own CSV, so it works for any covered company, including those outside the screener's top 50:

```gs
=IF($A2="","",CHOOSECOLS(CHOOSEROWS(IMPORTDATA("https://amberstocks.com/api/v1/t/"&$A2&"?format=csv"),2),2,3,6,13,11,15))
```

The numbers select `name`, `sector`, `market_cap_m`, `true_fcf_margin_pct`, `sbc_pct_revenue`, and `net_dilution_4y_cagr_pct` from the CSV header.

## Sharing checklist

1. Create a public read-only Google Sheet using the two tabs above.
2. Name it **"Free True FCF & SBC Dilution Stock Screener (SEC EDGAR, Live)"**.
3. Add a link back to `https://amberstocks.com/developers` in the sheet header so anyone who makes a copy can inspect the methodology and per-ticker SEC filing links.
