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
3. Pull any column dynamically by matching the header name from `Amber_Screener!1:1`:

```gs
=IF($A2="","",INDEX(Amber_Screener!$A:$Z, MATCH($A2, Amber_Screener!$A:$A, 0), MATCH("true_fcf_margin_pct", Amber_Screener!$1:$1, 0)))
```

Replace `"true_fcf_margin_pct"` with `"name"`, `"sector"`, `"market_cap_m"`, `"sbc_pct_revenue"`, or `"net_dilution_4y_cagr_pct"` for the other columns.

## Sharing checklist

1. Create a public read-only Google Sheet using the two tabs above.
2. Name it **"Free True FCF & SBC Dilution Stock Screener (SEC EDGAR, Live)"**.
3. Add a link back to `https://amberstocks.com/developers` in the sheet header so anyone who makes a copy can inspect the methodology and per-ticker SEC filing links.
