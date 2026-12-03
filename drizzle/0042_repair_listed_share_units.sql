-- Repair only identities, periods and stored values matching the reviewed SEC evidence.
-- Shares and prices use millions and USD, as in the product schema.
-- Issuer reports and exact legacy values are recorded in src/data/verified-listed-shares.json.
-- SNDK split filing: https://www.sec.gov/Archives/edgar/data/2023554/000162828026068243/sndk-20261029.htm
-- EMBJ ADS ratio change: https://www.sec.gov/Archives/edgar/data/1355444/000129281426005066/embj20261029_6k.htm
-- EMBJ shares outstanding at 2025-12-31: https://www.sec.gov/Archives/edgar/data/1355444/000162828026021824/erj-20251231.htm
DO $migration$
DECLARE
  evidence constant jsonb := $evidence$
[
  {"asof": "2026-11-30", "available": "2026-12-01", "cap": [4315.45], "cik": "0001131399", "outstanding": 4067451066, "periods": {"2021-12-31": 4052, "2022-12-31": 4084, "2023-12-31": 4111, "2024-12-31": 4142, "2025-12-31": 4117}, "ratio": 2, "ticker": "GSK"},
  {"asof": "2026-09-30", "available": "2026-11-17", "cap": [2978], "cik": "0001549802", "outstanding": 2691000000, "periods": {"2021-12-31": 3107, "2022-12-31": 3181, "2023-12-31": 3171, "2024-12-31": 3076, "2025-12-31": 2978}, "ratio": 2, "ticker": "JD"},
  {"asof": "2026-09-30", "available": "2026-11-17", "cap": [3472], "cik": "0001809587", "outstanding": 3300002619, "periods": {"2021-12-31": 3549, "2022-12-31": 3569, "2023-12-31": 3612, "2024-12-31": 3537, "2025-12-31": 3472}, "ratio": 3, "ticker": "BEKE"},
  {"asof": "2025-12-31", "available": "2026-03-30", "cap": [2392.125889], "cik": "0001826168", "outstanding": 2392125889, "periods": {"2021-12-31": 2421, "2022-12-31": 2420, "2023-12-31": 2421, "2024-12-31": 2420, "2025-12-31": 2414}, "ratio": 5, "ticker": "TIMB"},
  {"asof": "2026-03-18", "available": "2026-04-10", "cap": [2027.7], "cik": "0001791706", "outstanding": 2136511006, "periods": {"2021-12-31": 1853, "2022-12-31": 1941, "2023-12-31": 2115, "2024-12-31": 2129, "2025-12-31": 2143}, "ratio": 2, "ticker": "LI"},
  {"asof": "2026-09-30", "available": "2026-11-06", "cap": [1071.99493], "cik": "0001190723", "outstanding": 1009639756, "periods": {"2021-12-31": 1181, "2022-12-31": 1181, "2023-12-31": 1179, "2024-12-31": 1127, "2025-12-31": 1056}, "ratio": 2, "ticker": "TS"},
  {"asof": "2026-11-30", "available": "2026-12-01", "cap": [8952.3], "cik": "0001900304", "outstanding": 8748432985, "periods": {"2021-12-31": 9235, "2022-12-31": 9239, "2023-12-31": 9263, "2024-12-31": 9175, "2025-12-31": 9026}, "ratio": 2, "ticker": "HLN"},
  {"asof": "2025-12-31", "available": "2026-02-19", "cap": [1256.010314], "cik": "0000863064", "outstanding": 1627226528, "periods": {}, "ratio": 1, "ticker": "RIO"}
]
$evidence$::jsonb;
  changed integer := 0;
  n integer;
BEGIN
  WITH records AS (
    SELECT ticker, cik, ratio, periods
    FROM jsonb_to_recordset(evidence)
      AS r(ticker text, cik text, ratio double precision, periods jsonb)
  ), periods AS (
    SELECT r.ticker, r.cik, r.ratio, p.key AS period_end, p.value::double precision AS old_shares
    FROM records r CROSS JOIN LATERAL jsonb_each_text(r.periods) AS p
  )
  UPDATE annual_financials AS a
  SET diluted_shares = a.diluted_shares / p.ratio
  FROM companies AS c, periods AS p
  WHERE c.ticker = p.ticker AND ltrim(c.cik, '0') = ltrim(p.cik, '0')
    AND a.ticker = c.ticker AND a.period_end_date = p.period_end
    AND a.diluted_shares = p.old_shares;
  GET DIAGNOSTICS n = ROW_COUNT;
  changed := changed + n;
  IF EXISTS (
    SELECT 1 FROM annual_financials a
    JOIN companies c ON c.ticker = a.ticker
    JOIN jsonb_to_recordset(evidence) AS r(ticker text, cik text, periods jsonb) ON c.ticker = r.ticker
      AND ltrim(c.cik, '0') = ltrim(r.cik, '0')
    CROSS JOIN LATERAL jsonb_each_text(r.periods) AS p(period_end, shares)
    WHERE a.period_end_date = p.period_end AND a.diluted_shares = p.shares::double precision
  ) THEN
    RAISE EXCEPTION 'Unable to verify the annual listed-share repair';
  END IF;

  -- SNDK's October 2026 financials predate its verified 8-for-1 split.
  UPDATE annual_financials AS a
  SET diluted_shares = a.diluted_shares * 8
  FROM companies AS c
  WHERE c.ticker = 'SNDK' AND ltrim(c.cik, '0') = '2023554'
    AND c.price_as_of >= '2026-11-20' AND a.ticker = c.ticker
    AND (
      (a.period_end_date = '2023-06-30' AND a.fiscal_year = 'FY23' AND a.diluted_shares = 145) OR
      (a.period_end_date = '2024-06-28' AND a.fiscal_year = 'FY24' AND a.diluted_shares = 145) OR
      (a.period_end_date = '2025-06-27' AND a.fiscal_year = 'FY25' AND a.diluted_shares = 145) OR
      (a.period_end_date = '2026-07-03' AND a.fiscal_year = 'FY26' AND a.diluted_shares = 155) OR
      (a.fiscal_year = 'TTM' AND (a.period_end_date IS NULL OR a.period_end_date = '2026-10-02')
        AND a.diluted_shares = 154 AND c.last_filing_accession = '0001628280-26-068601')
    );
  GET DIAGNOSTICS n = ROW_COUNT;
  changed := changed + n;
  IF EXISTS (
    SELECT 1 FROM annual_financials a JOIN companies c ON c.ticker = a.ticker
    WHERE c.ticker = 'SNDK' AND ltrim(c.cik, '0') = '2023554'
      AND c.price_as_of >= '2026-11-20' AND (
        (a.period_end_date = '2023-06-30' AND a.fiscal_year = 'FY23' AND a.diluted_shares = 145) OR
        (a.period_end_date = '2024-06-28' AND a.fiscal_year = 'FY24' AND a.diluted_shares = 145) OR
        (a.period_end_date = '2025-06-27' AND a.fiscal_year = 'FY25' AND a.diluted_shares = 145) OR
        (a.period_end_date = '2026-07-03' AND a.fiscal_year = 'FY26' AND a.diluted_shares = 155) OR
        (a.fiscal_year = 'TTM' AND (a.period_end_date IS NULL OR a.period_end_date = '2026-10-02')
          AND a.diluted_shares = 154 AND c.last_filing_accession = '0001628280-26-068601')
      )
  ) THEN
    RAISE EXCEPTION 'Unable to verify the Sandisk split repair';
  END IF;

  -- EMBJ's 2025 financials use four ordinary shares per ADS. Its new
  -- one-for-one ADS ratio became effective on 2026-11-16.
  UPDATE annual_financials AS a
  SET diluted_shares = a.diluted_shares * 4
  FROM companies AS c
  WHERE c.ticker = 'EMBJ' AND ltrim(c.cik, '0') = '1355444'
    AND c.price_as_of >= '2026-11-16' AND a.ticker = c.ticker
    AND (
      (a.fiscal_year = 'FY21' AND a.period_end_date = '2021-12-31' AND a.diluted_shares = 184) OR
      (a.fiscal_year = 'FY22' AND a.period_end_date = '2022-12-31' AND a.diluted_shares = 184) OR
      (a.fiscal_year = 'FY23' AND a.period_end_date = '2023-12-31' AND a.diluted_shares = 184) OR
      (a.fiscal_year = 'FY24' AND a.period_end_date = '2024-12-31' AND a.diluted_shares = 184) OR
      (a.fiscal_year = 'FY25' AND a.period_end_date = '2025-12-31' AND a.diluted_shares = 183)
    );
  GET DIAGNOSTICS n = ROW_COUNT;
  changed := changed + n;
  IF EXISTS (
    SELECT 1 FROM annual_financials a JOIN companies c ON c.ticker = a.ticker
    WHERE c.ticker = 'EMBJ' AND ltrim(c.cik, '0') = '1355444'
      AND c.price_as_of >= '2026-11-16' AND (
        (a.fiscal_year = 'FY21' AND a.period_end_date = '2021-12-31' AND a.diluted_shares = 184) OR
        (a.fiscal_year = 'FY22' AND a.period_end_date = '2022-12-31' AND a.diluted_shares = 184) OR
        (a.fiscal_year = 'FY23' AND a.period_end_date = '2023-12-31' AND a.diluted_shares = 184) OR
        (a.fiscal_year = 'FY24' AND a.period_end_date = '2024-12-31' AND a.diluted_shares = 184) OR
        (a.fiscal_year = 'FY25' AND a.period_end_date = '2025-12-31' AND a.diluted_shares = 183)
      )
  ) THEN
    RAISE EXCEPTION 'Unable to verify the EMBJ ADS ratio repair';
  END IF;

  -- The 2025 annual filing reports 722,766,139 ordinary shares outstanding.
  -- Preserve a newer filing's count and any price quoted before the ADS change.
  UPDATE companies AS c
  SET market_cap = round(c.price * 722.766139), updated_at = statement_timestamp()
  WHERE c.ticker = 'EMBJ' AND ltrim(c.cik, '0') = '1355444' AND c.price > 0
    AND c.price_as_of >= '2026-11-16' AND c.last_filing_date <= '2026-11-10'
    AND abs(c.market_cap - c.price * 183) <= 0.51;
  GET DIAGNOSTICS n = ROW_COUNT;
  changed := changed + n;
  IF EXISTS (
    SELECT 1 FROM companies c
    WHERE c.ticker = 'EMBJ' AND ltrim(c.cik, '0') = '1355444' AND c.price > 0
      AND c.price_as_of >= '2026-11-16' AND c.last_filing_date <= '2026-11-10'
      AND abs(c.market_cap - c.price * 183) <= 0.51
  ) THEN
    RAISE EXCEPTION 'Unable to verify the EMBJ market-cap repair';
  END IF;

  -- Update current outstanding-share capitalization only if the saved amount
  -- still matches the known legacy unit and no later company filing supersedes it.
  WITH records AS (
    SELECT ticker, cik, ratio, available, outstanding, cap
    FROM jsonb_to_recordset(evidence)
      AS r(ticker text, cik text, ratio double precision, available text,
           outstanding double precision, cap jsonb)
  )
  UPDATE companies AS c
  SET market_cap = round(c.price * r.outstanding / r.ratio / 1000000),
      updated_at = statement_timestamp()
  FROM records AS r
  WHERE c.ticker = r.ticker AND ltrim(c.cik, '0') = ltrim(r.cik, '0')
    AND c.price > 0 AND c.price_as_of >= r.available::date
    AND c.last_filing_date <= r.available AND r.outstanding > 0 AND r.ratio > 0
    AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(r.cap) AS old(shares)
                WHERE abs(c.market_cap - c.price * old.shares::double precision) <= 0.51);
  GET DIAGNOSTICS n = ROW_COUNT;
  changed := changed + n;
  IF EXISTS (
    SELECT 1 FROM companies c
    JOIN jsonb_to_recordset(evidence)
      AS r(ticker text, cik text, ratio double precision, available text, outstanding double precision, cap jsonb)
      ON c.ticker = r.ticker AND ltrim(c.cik, '0') = ltrim(r.cik, '0')
    CROSS JOIN LATERAL jsonb_array_elements_text(r.cap) AS old(shares)
    WHERE c.price > 0 AND c.price_as_of >= r.available::date AND c.last_filing_date <= r.available
      AND r.outstanding > 0 AND r.ratio > 0
      AND abs(c.market_cap - c.price * old.shares::double precision) <= 0.51
  ) THEN
    RAISE EXCEPTION 'Unable to verify the listed-share market-cap repair';
  END IF;

  -- Quarterly JSON is kept in original order and is repaired only on an exact
  -- period and count match. The SNDK quarters also require the original filing.
  WITH records AS (
    SELECT ticker, cik, ratio, periods
    FROM jsonb_to_recordset(evidence)
      AS r(ticker text, cik text, ratio double precision, periods jsonb)
  ), candidates AS (
    SELECT c.ticker, c.cik, c.last_filing_accession, c.price_as_of,
           CASE WHEN jsonb_typeof(c.quarterly_financials) = 'array'
                THEN c.quarterly_financials ELSE '[]'::jsonb END AS quarters,
           r.ratio, r.periods
    FROM companies c LEFT JOIN records r ON c.ticker = r.ticker
      AND ltrim(c.cik, '0') = ltrim(r.cik, '0')
    WHERE r.ticker IS NOT NULL OR (c.ticker = 'SNDK' AND ltrim(c.cik, '0') = '2023554')
  ), corrected AS (
    SELECT c.ticker, c.cik, c.price_as_of, c.last_filing_accession, c.quarters AS original,
           jsonb_agg(
      CASE
        WHEN jsonb_typeof(q.item->'dilutedShares') <> 'number' THEN q.item
        WHEN c.ratio > 0 AND c.periods ? (q.item->>'periodEndDate')
          AND (q.item->>'dilutedShares')::double precision =
              (c.periods->>(q.item->>'periodEndDate'))::double precision
          THEN jsonb_set(q.item, '{dilutedShares}', to_jsonb((q.item->>'dilutedShares')::double precision / c.ratio))
        WHEN c.ticker = 'SNDK' AND c.price_as_of >= '2026-11-20'
          AND c.last_filing_accession = '0001628280-26-068601'
          AND (q.item->>'fiscalYear', (q.item->>'dilutedShares')::double precision) IN (
            ('24Q1',145), ('24Q3',145), ('24Q4',145), ('25Q1',145),
            ('25Q4',149), ('26Q1',156), ('26Q2',157), ('26Q4',154))
          THEN jsonb_set(q.item, '{dilutedShares}', to_jsonb((q.item->>'dilutedShares')::double precision * 8))
        ELSE q.item
      END ORDER BY q.ordinality) AS quarters
    FROM candidates c CROSS JOIN LATERAL jsonb_array_elements(c.quarters) WITH ORDINALITY AS q(item, ordinality)
    GROUP BY c.ticker, c.cik, c.price_as_of, c.last_filing_accession, c.quarters
  )
  UPDATE companies AS c SET quarterly_financials = x.quarters, updated_at = statement_timestamp()
  FROM corrected x
  WHERE c.ticker = x.ticker AND c.cik = x.cik
    AND c.price_as_of IS NOT DISTINCT FROM x.price_as_of
    AND c.last_filing_accession IS NOT DISTINCT FROM x.last_filing_accession
    AND c.quarterly_financials = x.original
    AND c.quarterly_financials IS DISTINCT FROM x.quarters;
  GET DIAGNOSTICS n = ROW_COUNT;
  changed := changed + n;

  IF EXISTS (
    SELECT 1 FROM companies c
    LEFT JOIN jsonb_to_recordset(evidence) AS r(ticker text, cik text, ratio double precision, periods jsonb)
      ON c.ticker = r.ticker AND ltrim(c.cik, '0') = ltrim(r.cik, '0')
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(c.quarterly_financials) = 'array' THEN c.quarterly_financials ELSE '[]'::jsonb END
    ) AS q(item)
    WHERE jsonb_typeof(q.item->'dilutedShares') = 'number' AND (
      (r.ratio > 0 AND r.periods ? (q.item->>'periodEndDate')
        AND (q.item->>'dilutedShares')::double precision = (r.periods->>(q.item->>'periodEndDate'))::double precision) OR
      (c.ticker = 'SNDK' AND ltrim(c.cik, '0') = '2023554' AND c.price_as_of >= '2026-11-20'
        AND c.last_filing_accession = '0001628280-26-068601'
        AND (q.item->>'fiscalYear', (q.item->>'dilutedShares')::double precision) IN (
          ('24Q1',145), ('24Q3',145), ('24Q4',145), ('25Q1',145),
          ('25Q4',149), ('26Q1',156), ('26Q2',157), ('26Q4',154)))
    )
  ) THEN
    RAISE EXCEPTION 'Unable to verify the quarterly listed-share repair';
  END IF;

  IF changed > 0 THEN
    DELETE FROM search_index_snapshots;
  END IF;
END
$migration$;
