"""Recover bank accounting scope from filed EPS tables and intangible disclosures."""

from decimal import Decimal
import re


BASIC_NUMERATOR = re.compile(
    r"\bbasic earnings per (?:common )?share(?: data)? (?:is|are) calculated by dividing net income"
    r"(?: available to common (?:shareholders|stockholders))? by the weighted average number of common shares"
    r" outstanding during the period\.", re.I,
)
EPS_CLAIMS = re.compile(r"\b(?:preferred (?:stock|shares|dividends)|participating securit|two.class|income allocation)", re.I)
EARNINGS_INPUTS = (
    "PreferredStockDividendsAndOtherAdjustments",
    "PreferredStockDividendsIncomeStatementImpact",
    "ParticipatingSecuritiesDistributedAndUndistributedEarnings",
    "UndistributedEarningsLossAllocatedToParticipatingSecuritiesBasic",
    "UndistributedEarningsAllocatedToParticipatingSecurities",
)
EPS_ROWS = (
    re.compile(r"net income(?: as reported)?$"),
    re.compile(r"weighted average common shares outstanding$"),
    re.compile(r"basic earnings per (?:common )?share$"),
)

OTHER = re.compile(r"(?:intangible assets|intangibles)(?:,? net)?$")
GOODWILL_TAG = "us-gaap:IntangibleAssetsNetIncludingGoodwill"
ATTR = re.compile(r"""([\w:-]+)\s*=\s*(['"])(.*?)\2""", re.S)
INLINE_CONTEXT = re.compile(r"<xbrli:context\b([^>]*)>(.*?)</xbrli:context\s*>", re.I | re.S)
INLINE_UNIT = re.compile(r"<xbrli:unit\b([^>]*)>\s*<xbrli:measure>iso4217:USD</xbrli:measure>\s*</xbrli:unit\s*>", re.I | re.S)
INLINE_ROW = re.compile(r"<tr\b[^>]*>((?:(?!<tr\b).)*?)</tr\s*>", re.I | re.S)
INLINE_FACT = re.compile(r"<ix:nonfraction\b([^>]*)>\s*([\d,]+(?:\.\d+)?)\s*</ix:nonfraction\s*>", re.I | re.S)
INLINE_DATE = re.compile(r"<xbrli:instant>\s*(\d{4}-\d{2}-\d{2})\s*</xbrli:instant>", re.I)
INLINE_ENTITY = re.compile(r"<xbrli:identifier\b[^>]*>\s*(\d+)\s*</xbrli:identifier>", re.I)
INTANGIBLE_GROUP = re.compile(r"(?:(?:core deposit|customer (?:list|relationship)(?: and other)?|"
                              r"(?:trade ?mark|trade and domain names?))\b[^.]*?\b(?:finite|indefinite) lives?)$")
CARRYING_AMOUNT = re.compile(r"(?:net carrying amount|carrying amount)$")
PREFERRED = re.compile(r"(?:(?:non[- ]?convertible|non[- ]?cumulative|cumulative|perpetual) )?preferred (?:stock|equity)$")
TCE_TITLE = re.compile(r"(?:calculation of )?(?:total )?tangible common (?:(?:share|stock)holders'? )?equity(?: ratio)?(?: \(at period end\))?$")


def earnings_proof(source, labels, raw, facts, accession, start, end, quarters):
    blocks = source.NOTES.visible_blocks(raw)
    formulas = {match[0] for block in blocks if (match := BASIC_NUMERATOR.search(block)) and not EPS_CLAIMS.search(block)}
    if len(formulas) != 1 or any(amount for tag in EARNINGS_INPUTS
                                 for amount in source.fact_values(facts, tag, "USD", accession, start, end)):
        return None
    anchor = [(tag, unit) for tag, unit in (("NetIncomeLoss", "USD"),
              ("WeightedAverageNumberOfSharesOutstandingBasic", "shares"), ("EarningsPerShareBasic", "USD/shares"))]
    expected = [source.fact_values(facts, tag, unit, accession, start, end) for tag, unit in anchor]
    if any(len(values) != 1 for values in expected):
        return None
    expected = [next(iter(values)) for values in expected]

    for ordinal, table in enumerate(source.TABLES.FilingTables(raw).tables, 1):
        names = [labels.row_label(row) for row in table]
        rows = [[i for i, name in enumerate(names) if pattern.fullmatch(name)] for pattern in EPS_ROWS]
        if any(len(matches) != 1 for matches in rows):
            continue
        numerator, average, eps = (match[0] for match in rows)
        if not numerator < average < eps or any(EPS_CLAIMS.search(name) or source.TABLES.ADJUSTED.search(name) for name in names):
            continue
        numerator_values, averages, eps_values = (
            list(labels.TANGIBLE.figures(source.TABLES, table[i])) for i in (numerator, average, eps))
        if not len(numerator_values) == len(averages) == len(eps_values):
            continue
        scales = {source.TABLES.SCALES[match[1].lower()] for row in table[:numerator] for _, _, text in row
                  if (match := source.TABLES.SCALE.search(text))}
        if len(scales) != 1:
            continue
        [scale] = scales
        for position, (column, amount, printed) in enumerate(numerator_values):
            if source.TABLES.column_period(table[:numerator], column) != (end, quarters):
                continue
            if [amount * scale, averages[position][1] * scale, eps_values[position][1]] != expected:
                continue
            candidate = source.corroborate([{"amount": amount, "scale": scale, "table": ordinal, "row": numerator + 1,
                                          "column": column + 1, "printed": printed,
                                          "soleReportedNumerator": True}], facts, accession, start, end)
            if candidate:
                return {**candidate, "method": "filed-basic-eps-formula-and-exact-dated-table",
                        "formula": next(iter(formulas)), "weightedSharesRow": average + 1, "basicEpsRow": eps + 1}
    return None


def attrs(text):
    return {key.lower(): value for key, _, value in ATTR.findall(text)}


def inline_combined_fact(source, raw, cik, period, balance_line):
    body = raw.decode("utf-8", errors="replace")
    contexts = set()
    for heading, content in INLINE_CONTEXT.findall(body):
        identifiers, dates = INLINE_ENTITY.findall(content), INLINE_DATE.findall(content)
        if (len(identifiers) == 1 and int(identifiers[0]) == int(cik) and dates == [period]
                and not re.search(r"<xbrli:(?:segment|scenario)\b", content, re.I)):
            if key := attrs(heading).get("id"):
                contexts.add(key)
    units = {attrs(heading).get("id") for heading in INLINE_UNIT.findall(body)}
    for row in INLINE_ROW.finditer(body):
        if GOODWILL_TAG not in row[1]:
            continue
        blocks = source.NOTES.visible_blocks(row[1].encode())
        if not blocks or blocks[0].strip() != balance_line["label"].strip():
            continue
        for attr_text, printed in INLINE_FACT.findall(row[1]):
            attributes = attrs(attr_text)
            scale = attributes.get("scale", "0")
            if (attributes.get("name") != GOODWILL_TAG or attributes.get("contextref") not in contexts
                    or not attributes.get("unitref") or attributes["unitref"] not in units
                    or attributes.get("sign") == "-" or scale not in ("0", "3", "6")
                    or Decimal(printed.replace(",", "")) * 10 ** int(scale) != balance_line["amount"]):
                continue
            return {"tag": attributes["name"], "context": attributes["contextref"], "unit": attributes["unitref"],
                    "printed": printed, "scale": int(scale), "instant": period}
    return None


def other_intangibles_schedule(labels, document, period, other):
    for ordinal, table in enumerate(document, 1):
        names = [labels.row_label(row) for row in table]
        if names.count("total intangible assets, net") != 1:
            continue
        end = names.index("total intangible assets, net")
        if (end < 3 or names[end - 3:end] != ["total intangible assets", "gross carrying amount", "accumulated amortization"]
                or any("servicing" in name for name in names[:end])):
            continue
        normalized = labels.PRIOR.normalized_table(table)
        totals = list(labels.TANGIBLE.figures(labels.TABLES, table[end]))
        for pos, (column, total, printed) in enumerate(totals):
            if not labels.TANGIBLE.dated_column(labels.TABLES, normalized[:end - 3], column, period):
                continue
            for scale in labels.TANGIBLE.scales(labels.TABLES, table, end):
                gross, amort = (labels.numbered_amount(table[i], pos, len(totals)) for i in (end - 2, end - 1))
                if not gross or not amort or gross[1] + amort[1] != total or total * scale != other:
                    continue
                components = []
                for i, name in enumerate(names[:end - 3]):
                    if not INTANGIBLE_GROUP.fullmatch(name):
                        continue
                    j = next((j for j in range(i + 1, min(i + 5, end - 3))
                              if CARRYING_AMOUNT.fullmatch(names[j])), None)
                    amount = labels.numbered_amount(table[j], pos, len(totals)) if j else None
                    if amount:
                        components.append({"row": j + 1, "label": table[i][0][2], "amount": int(amount[1] * scale)})
                if components and all(row["amount"] > 0 for row in components) and sum(row["amount"] for row in components) == other:
                    return {"table": ordinal, "row": end + 1, "netOtherIntangibles": other, "printed": printed,
                            "assetClasses": components}
    return None


def aggregate_reconciliation(labels, book_reader, document, period, book, assets, deduction):
    for ordinal, table in enumerate(document, 1):
        names = [book_reader.normalized(labels.TANGIBLE, row) for row in table]
        for opening, name in enumerate(names):
            if not (book_reader.is_parent(name) or book_reader.is_common(name)) or not table[opening]:
                continue
            anchor = list(labels.TANGIBLE.figures(labels.TABLES, table[opening]))
            normalized = labels.PRIOR.normalized_table(table)
            for pos, (column, value, printed) in enumerate(anchor):
                if not labels.TANGIBLE.dated_column(labels.TABLES, normalized[:opening], column, period):
                    continue
                window = [(i, title) for i, title in enumerate(names[opening + 1:opening + 7], opening + 1) if title]
                at = next((i for i, (_, title) in enumerate(window) if TCE_TITLE.fullmatch(title)), None)
                if at is None:
                    continue
                found = window[:at]
                if not found or len(found) not in (1, 2) or not OTHER.fullmatch(found[-1][1]):
                    continue
                if len(found) == 2 and not PREFERRED.fullmatch(found[0][1]):
                    continue
                closing = window[at][0]
                before = [labels.numbered_amount(table[j], pos, len(anchor)) for j, _ in found]
                after = labels.numbered_amount(table[closing], pos, len(anchor))
                if not after or not all(before):
                    continue
                preferred = abs(before[0][1]) if len(before) == 2 else Decimal(0)
                total = abs(before[-1][1])
                for scale in labels.TANGIBLE.scales(labels.TABLES, table, opening):
                    if (value - preferred) * scale != book or total * scale != deduction or after[1] * scale != book - deduction:
                        continue
                    assets_line = next((j for j in range(closing + 1, min(closing + 4, len(table)))
                                        if labels.TANGIBLE.ASSETS_TOTAL.fullmatch(names[j])), None)
                    reported_assets = labels.numbered_amount(table[assets_line], pos, len(anchor)) if assets_line else None
                    if not reported_assets or reported_assets[1] * scale != assets:
                        continue
                    yield {"table": ordinal, "row": closing + 1, "printed": after[2],
                           "parentEquityPrinted": printed, "parentEquity": int(value * scale),
                           "preferredEquity": int(preferred * scale), "deduction": deduction, "assets": assets}


def tangible_fallback(module, raw_documents, facts, cik, period, book, shares, annual):
    labels, bank = module.SUPPLEMENT, module.BANK
    assets, goodwill, other, combined = (facts.get(tag, []) for tag in (
        "Assets", "Goodwill", "IntangibleAssetsNetExcludingGoodwill", "IntangibleAssetsNetIncludingGoodwill"))
    services = {amount for tag in bank.SERVICING_TAGS for amount in facts.get(tag, []) if amount > 0}
    if len(assets) != 1 or len(goodwill) > 1 or len(other) > 1 or len(combined) > 1:
        return None
    [asset_total] = assets
    solutions = []
    for raw, url in raw_documents:
        tables = labels.TABLES.FilingTables(raw).tables
        if combined and not services:
            for ordinal, rows in enumerate(tables, 1):
                for balance in labels.supplemental_balance(rows, period, book, asset_total):
                    if len(balance["deductions"]) != 1:
                        continue
                    line = balance["deductions"][0]
                    if (line["kind"] != "other" or not OTHER.fullmatch(labels.TANGIBLE.label(line["label"]))
                            or [line["amount"]] != combined):
                        continue
                    inline = inline_combined_fact(labels.SOURCE, raw, cik, period, line)
                    if not inline:
                        continue
                    value = bank.canonical({"deductions": [{**line, "kind": "combined"}]}, book, facts, False)
                    if value["status"] == "reconciled":
                        solutions.append({**value, "method": "dated-balance-sheet-with-explicit-combined-inline-tag",
                                          "source": url, "table": ordinal, "balanceSheet": balance, "inlineFact": inline})
        if goodwill and other and len(services) == 1:
            other_amount = other[0]
            split = other_intangibles_schedule(labels, tables, period, other_amount)
            if not split:
                continue
            bridge = next(aggregate_reconciliation(labels, module.COMMON.BOOK, tables, period, book, asset_total,
                                                   goodwill[0] + other_amount), None)
            if not bridge:
                continue
            value = bank.canonical({"deductions": [{"kind": "goodwill", "amount": goodwill[0]},
                                                   {"kind": "other", "amount": other_amount}]}, book, facts, False, services)
            if value["status"] == "reconciled":
                value["scope"] = ["filed-acquisition-intangible-schedule-excludes-servicing"]
                solutions.append({**value, "method": "dated-issuer-bridge-with-closed-acquisition-intangible-schedule",
                                  "source": url, "reconciliation": bridge, "schedule": split,
                                  "retainedServicingCarryingValue": next(iter(services))})
    if len({proof["tangibleCommonEquity"] for proof in solutions}) != 1:
        return None
    value = solutions[0]["tangibleCommonEquity"]
    return {"status": "reconciled", "tangibleCommonEquity": value,
            "tangibleBookPerFiscalShare": value / shares, "proof": solutions[0]}
