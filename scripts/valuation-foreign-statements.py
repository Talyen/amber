"""Select comparable, issuer-reported foreign financial statements from SEC facts."""

from datetime import date, datetime
import math

TAGS = {
    "us-gaap": {
        "revenue": ("RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet", "Revenues",
                    "OperatingRevenue", "RevenueFromContractWithCustomerIncludingAssessedTax"),
        "operating": ("OperatingIncomeLoss",),
        "net": ("NetIncomeLoss", "ProfitLoss"),
        "shares": ("WeightedAverageNumberOfDilutedSharesOutstanding",),
    },
    "ifrs-full": {
        "revenue": ("Revenue", "RevenueFromContractsWithCustomers"),
        "operating": ("ProfitLossFromOperatingActivities",),
        "net": ("ProfitLossAttributableToOwnersOfParent", "ProfitLoss"),
        "shares": ("AdjustedWeightedAverageShares",),
    },
}


def value(tree, tags, unit, filing, span):
    """Require a unique unsegmented company-facts value from this filing."""
    for tag in tags:
        rows = tree.get(tag, {}).get("units", {}).get(unit, [])
        matches = {row["val"] for row in rows
                   if row.get("accn") == filing["accession"] and row.get("filed") == filing["filed"]
                   and (row.get("start"), row.get("end")) == span
                   and isinstance(row.get("val"), (int, float)) and math.isfinite(row["val"])}
        if len(matches) == 1:
            return next(iter(matches)), tag
        if len(matches) > 1:
            return None, None
    return None, None


def foreign_statement(packet, manifest, row, catalog, facts, cutoff_at, formation):
    """Return a timely comparative 6-K or annual 20-F/40-F and its original currency."""
    del packet, manifest, row
    recent = catalog["filings"]["recent"]
    filings = []
    amendments = set()
    for index, form in enumerate(recent["form"]):
        if form not in ("6-K", "20-F", "40-F", "6-K/A", "20-F/A", "40-F/A"):
            continue
        timestamp = recent["acceptanceDateTime"][index]
        if not timestamp:
            continue
        accepted = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        if accepted >= cutoff_at or recent["filingDate"][index] > formation:
            continue
        report_end = recent["reportDate"][index]
        if form.endswith("/A"):
            amendments.add((form[:-2], report_end))
            continue
        filings.append({"accession": recent["accessionNumber"][index], "acceptedAt": accepted.isoformat(),
                        "filed": recent["filingDate"][index], "form": form, "periodEnd": report_end,
                        "document": recent["primaryDocument"][index]})

    for filing in sorted(filings, key=lambda entry: (entry["filed"], entry["acceptedAt"]), reverse=True):
        if (filing["form"], filing["periodEnd"]) in amendments:
            continue
        if filing["form"] != "6-K" and any(item["form"] == "6-K" and item["filed"] > filing["filed"] for item in filings):
            continue
        for namespace, tags in TAGS.items():
            tree = facts.get("facts", {}).get(namespace, {})
            op = tree.get(tags["operating"][0], {}).get("units", {})
            currencies = sorted(op, key=lambda unit: (-len(op[unit]), unit != "USD", unit))
            for currency in currencies:
                if len(currency) != 3 or not currency.isupper():
                    continue
                rows = [item for item in op[currency]
                        if item.get("accn") == filing["accession"] and item.get("filed") == filing["filed"]
                        and item.get("start") and item.get("end")]
                spans = set()
                for item in rows:
                    try:
                        start, end = date.fromisoformat(item["start"]), date.fromisoformat(item["end"])
                    except ValueError:
                        continue
                    days = (end - start).days + 1
                    age = (date.fromisoformat(formation) - end).days
                    if 70 <= days <= 400 and 0 <= age <= 950 and item["end"] <= filing["filed"]:
                        spans.add((item["start"], item["end"]))
                for current in sorted(spans, key=lambda span: (span[1], span[0]), reverse=True):
                    age = (date.fromisoformat(formation) - date.fromisoformat(current[1])).days
                    if age > (125 if filing["form"] == "6-K" else 550):
                        continue
                    previous = []
                    for span in spans:
                        shifts = [(date.fromisoformat(now) - date.fromisoformat(old)).days
                                  for now, old in zip(current, span)]
                        if all(345 <= shift <= 385 for shift in shifts):
                            previous.append((sum(abs(shift - 365) for shift in shifts), span))
                    previous.sort()
                    if not previous or len(previous) > 1 and previous[0][0] == previous[1][0]:
                        continue
                    pair = (current, previous[0][1])
                    values = {}
                    selected_tags = {}
                    for metric in ("revenue", "operating", "net", "shares"):
                        unit = "shares" if metric == "shares" else currency
                        selected = [value(tree, tags[metric], unit, filing, span) for span in pair]
                        if any(item[0] is None for item in selected) or selected[0][1] != selected[1][1]:
                            break
                        values[metric] = [item[0] for item in selected]
                        selected_tags[metric] = selected[0][1]
                    else:
                        if min(values["revenue"] + values["shares"]) <= 0:
                            continue
                        periods = {"revenueTag": selected_tags["revenue"]}
                        for index, name in enumerate(("current", "prior")):
                            start, end = pair[index]
                            periods[name] = {"start": start, "end": end,
                                             "days": (date.fromisoformat(end) - date.fromisoformat(start)).days + 1,
                                             "revenue": values["revenue"][index],
                                             "operatingIncome": values["operating"][index]}
                        shares = {"accession": filing["accession"], "current": values["shares"][0],
                                  "prior": values["shares"][1],
                                  "logShareGrowth": math.log(values["shares"][0] / values["shares"][1])}
                        # 6-K report dates may identify the release date, so use the
                        # verified period end from the financial facts.
                        filing = {**filing, "periodEnd": current[1]}
                        return {"filing": filing, "periods": periods, "shares": shares, "net": values["net"][0],
                                "currency": currency, "source": {"namespace": namespace, "tags": selected_tags}}
    return None
