def filing_row:
  {ticker, securityId, cik, size, status: .evidence.status,
   lastPeriod: .evidence.lastPeriod, lastAccession: .evidence.lastAccession,
   annualPeriods: (.evidence.annuals // [] | length)};

def forecast_row:
  {ticker, securityId, issuerId, size, marketCap, status: .quote.status,
   price: .quote.price, quoteDate: .quote.quoteDate, lastFiling,
   incumbent: (.incumbent | if . == null then null
                            else {fairValue, shareholderIrrPct, route} end)};

def matches($selector):
  if type != "object" then false else
  [.ticker, .securityId, .issuerId, .cik, .cusip, .issuer, .reportedTicker,
   .historicalTicker, .marketTicker, .holding, .identity.ticker?, .identity.cik?, .quote.ticker?]
  | index($selector) != null
  end;

def counts:
  group_by(.) | map({key: .[0], value: length}) | from_entries;

def view($kind; $selector; $limit; rows; summary; detail):
  rows as $rows |
  if $selector == "" then
    {kind: $kind, rows: ($rows | length)} + summary
  else
    ($rows | map(select(matches($selector)))) as $matches |
    {kind: $kind, matched: ($matches | length),
     matches: ($matches[:$limit] | map(detail))}
  end;

def fundamental_errors:
  {horizon, metrics: (.metrics | map_values({pairedRows,
    maePctOfFormationScale: {incumbent: .incumbent.maePctOfFormationScale,
      persistence: .persistence.maePctOfFormationScale,
      normalized: .normalized.maePctOfFormationScale}}))};

def fundamental_row:
  {ticker, securityId, issuerId, route, lens, reason, stage, paths,
   actuals: [.actuals[] | {horizon, reason, periodEnd: .target.periodEnd,
     accession: .target.accession, revenue, cashFlowPerFormationShare}]};

def layout:
  if type == "object" then
    {kind: "json-object", fields: length,
     fieldSample: [limit(20; to_entries[] |
       {field: .key, type: (.value | type), entries: (.value |
         if type == "object" or type == "array" then length else null end)})]}
  elif type == "array" then
    {kind: "json-array", rows: length,
     firstRowFields: (.[0] | if type == "object" then [limit(20; keys_unsorted[])] else [] end)}
  else
    {kind: type}
  end;

def jsonl_view($selector; $limit):
  reduce inputs as $row ({kind: "jsonl", rows: 0, firstRowFields: [], matched: 0, matches: []};
    if .rows == 0 and ($row | type) == "object" then
      .firstRowFields = [$row | limit(20; keys_unsorted[])]
    else . end
    | .rows += 1
    | if $selector != "" and ($row | matches($selector)) then
        .matched += 1
        | if (.matches | length) < $limit then
            .matches += [$row | {ticker: (.ticker // .identity.ticker? // .quote.ticker? // null), securityId,
              issuerId, cik: (.cik // .identity.cik? // null), quoteDate,
              deployedFairValue: (.deployed.fairValue? // null),
              annualPeriods: (if (.annuals | type) == "array" then .annuals | length else null end)
            } | with_entries(select(.value != null))]
          else . end
      else . end)
  | if $selector == "" then del(.matched, .matches) else del(.firstRowFields) end;

def price_score:
  {formationDates, pairedCompanyObservations, distinctTickers, majorIndexWinners, bestMae, bestRmse,
   metrics, unresolvedCompanyObservations: .unresolvedOutcomeBounds.unresolvedCompanyObservations};

def ranking_score:
  {observations, verifiedOutcomes, observedWinners, picksPerMethod, formationCount: (.formations | length),
   methods: (.methods | map_values({hits, misses, unresolved, extraHitBounds, winnerDifferenceBoundsVsSize}
     | with_entries(select(.value != null))))};

($ARGS.named.selector // "") as $selector |
($ARGS.named.limit // 10) as $limit |
if ($limit | type) != "number" or $limit < 1 or $limit != ($limit | floor) then
  error("limit must be a positive integer")
elif $ARGS.named.jsonl == true then
  jsonl_view($selector; $limit)
elif type == "array" and length > 0 and all(.[]; type == "object" and has("evidence") and has("securityId")) then
  view("financial-ledger"; $selector; $limit; .;
    {statuses: (map(.evidence.status // "missing") | counts)}; filing_row)
elif type == "object" and (.rows | type) == "array" and has("modelInputs") then
  view("decision-forecast-ledger"; $selector; $limit; .rows;
    {statuses: (.rows | map(.quote.status // "missing") | counts)}; forecast_row)
elif type == "object" and (.rows | type) == "array" and has("forecastSha256") and has("byStage") then
  view("fundamental-score"; $selector; $limit; .rows;
    {decisionDate, outcomeAvailabilityThrough, coverage, aggregate: [.aggregate[] | fundamental_errors]}; fundamental_row)
elif type == "object" and (.panels | type) == "array" and has("recordedDevelopment") then
  if $selector == "" then
    {kind: "issuer-exposure", rows: ([.panels[].rows | length] | add // 0),
     panels: [.panels[].status | {source, use, rows, unidentifiedRows, issuers}]}
  else
    view("issuer-exposure"; $selector; $limit;
      [.panels[] | .status.source as $source | .rows[] | {source: $source, issuer, formation, quoteDate, reportedTicker, labels}];
      {}; .)
  end
elif type == "object" and (.candidates | type) == "array" and (.dispositions | type) == "array" and has("originalFilingCounts") then
  INDEX(.candidates[]; .securityId) as $forecasts |
  view("filing-based-forecasts"; $selector; $limit; .dispositions;
    {decision, eligibleHoldings, coverage, originalFilingCounts, forecastCount: (.candidates | length)};
    {ticker, securityId, issuerId, reason, lens,
     forecast: ($forecasts[.securityId] | if . == null then null else {exactPeriodEnd, filing, assumptions, normalized} end)})
elif type == "object" and (.receipts | type) == "array" and has("sizingRawMarks") then
  view("market-continuity"; $selector; $limit; .receipts;
    {statuses: (.receipts | map(.marketStatus // "missing") | counts)};
    {fund, holding, cik, historicalTicker, matchStatus, marketStatus, marketCloses})
elif type == "array" and length > 0 and all(.[]; type == "object" and has("holding") and has("matchStatus")) then
  view("historical-identities"; $selector; $limit; .;
    {statuses: (map(.matchStatus // "missing") | counts)};
    {fund, holding, cik, matchStatus, datedIdentity})
elif type == "object" and (.positions | type) == "object" and has("decisionManifestSha256") then
  view("wealth-receipt"; $selector; $limit; [.positions | to_entries[] | .key as $ticker | .value + {ticker: $ticker}];
    {coverage}; {ticker, securityId, marketTicker, executionNetGrowth, crossCheckedCloses, cashDistributions})
elif type == "object" and (.rows | type) == "array" and (.rows | length) > 0 and all(.rows[]; type == "object" and has("cusip")) then
  view("share-class-roster"; $selector; $limit; .rows; {period, originalHoldings};
    {securityId, cusip, isin, name, assetCategory, disposition, fundWeightPct, valueUsd})
elif type == "array" and length > 0 and all(.[]; type == "object" and has("ticker") and has("annuals") and has("marketCap")) then
  view("generated-companies"; $selector; $limit; .; {};
    {ticker, cik, name, price, marketCap, lastFiling})
elif type == "object" and (.companies | type) == "array" and (.withheld | type) == "array"
    and (.peerContexts | type) == "object" and has("snapshotSha256") and has("cutoffUtc") then
  view("formation-inputs"; $selector; $limit; (.companies + .withheld);
    {formation, cutoffUtc, snapshotSha256, qualified: (.companies | length),
     healthScreenPass: ([.companies[] | select(.health.pass == true)] | length),
     withheld: (.withheld | length),
     peers: (.peerContexts | map_values({count: (.securities | length),
       medianOperatingLogGrowth, medianOperatingMultiple}))};
    if has("reason") then
      {ticker, securityId, issuerId, reason, route, filing}
    else
      {ticker, securityId, issuerId, priceUsdPerShare, capitalizationUsd, quoteEvidence, filing, forecastPeerContext,
       comparablePeriods, dilutedShareEvidence, health, latestVerifiedBalance, signals}
    end)
elif type == "object" and (.companies | type) == "array" and has("clearsHurdleAtReportedSalesGrowth") then
  view("shortlist-underwriting"; $selector; $limit; .companies;
    {formation, scope, coverage, threshold, clearsHurdleAtReportedSalesGrowth};
    {ticker, issuerId, price, annualizedReportedRevenueBase, historicalAnnualRevenueGrowth,
     medianAnnualOperatingMargin, horizons})
elif $selector == "" and type == "object" and (.eightFormationComparison.methods | type) == "object" then
  {kind: "shortlist-ranking", horizon, scope,
   comparisons: (with_entries(select(.value | type == "object" and has("methods")) | .value |= ranking_score))}
elif $selector == "" and type == "object" and (.horizons | type) == "object" and (.horizons["5"].metrics | type) == "object" then
  {kind: "company-price-score", role, referenceRate, discount, horizons: (.horizons | map_values(price_score))}
elif $selector == "" and type == "object" and (.role == "operating-per-share-forecast-development" or .role == "expected-price-forecast-development") then
  {kind: "horizon-score", role, settingsTested: (.settingsTested // .squaredLossFit.settingsTested),
   decision, limitation: (.limitation // .limit), byHorizon}
elif $selector == "" then
  layout
else
  error("No record view for this format. Run without a selector to see its layout.")
end
