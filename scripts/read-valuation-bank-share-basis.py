"""Hand-reviewed filing rules for the share-unit changes inside frozen KRE windows."""

from datetime import date
from fractions import Fraction
import re


SYNOVUS_NOTICE = (
    "synovus-2014-split-completion.html.gz",
    "https://www.sec.gov/Archives/edgar/data/18349/000119312514204441/d726364dex991.htm",
)
HANMI_NOTICE = (
    "hanmi-2011-split.html.gz",
    "https://www.sec.gov/Archives/edgar/data/1109242/000119312511344418/d270543dex991.htm",
)


def printable(day):
    value = date.fromisoformat(day)
    return f"{value.strftime('%B')} {value.day}, {value.year}"


def starting_number(items, signed=False):
    for index, item in enumerate(items):
        if item == "$":
            continue
        if re.fullmatch(r"(?:\d{1,3}(?:,\d{3})+|\d+)", item):
            return int(item.replace(",", ""))
        if signed and re.fullmatch(r"\(\d[\d,]*\)?", item) and (item.endswith(")") or items[index + 1:index + 2] == [")"]):
            return -int(item.strip("()").replace(",", ""))
        break
    return None


def fiscal_balance(blocks, period, ticker, expected_issued, expected_equity):
    printed_date = printable(period)
    issued = f"{expected_issued:,}"
    starts = [i for i, line in enumerate(blocks) if issued in line and "issued at " + printed_date in line and
              (ticker == "SNV" or "shares issued at" in line) and re.search(
                  r"\bc\s*ommon stock\b", " ".join(blocks[max(0, i - 2):i + 1]), re.I)]
    for start in starts:
        others = blocks[start + 1:start + 39]
        treasury = [(line, re.search(r"(?:shares at cost:\s*|treasury stock, at cost\s*[–\u2014-]\s*)"
                                    r"(\d{1,3}(?:,\d{3})+)", line, re.I))
                    for line in others if "treasury stock" in line.lower() and printed_date in line]
        ending = [i for i, line in enumerate(others) if re.fullmatch(r"total shareholders['’] equity", line, re.I)]
        if len(treasury) != 1 or not treasury[0][1] or len(ending) != 1:
            continue
        if starting_number(others[ending[0] + 1:]) != expected_equity // 1000:
            continue
        region = blocks[max(0, start - 6):start + ending[0] + 1]
        claims = [i for i, x in enumerate(region) if re.match(r"^series [A-Z]+ preferred stock\b", x, re.I)]
        if any("noncontrolling interest" in x.lower() for x in region) or len(claims) != (1 if ticker == "SNV" else 0):
            continue
        if ticker == "FFIN" and any("preferred stock" in x.lower() for x in region):
            continue
        preferred = starting_number(region[claims[0] + 1:]) if claims else 0
        if preferred is None or expected_equity <= preferred * 1000:
            continue
        component_lines = [i for i, label in enumerate(others[:ending[0]]) if re.match(
            r"^(?:capital surplus|additional paid.in capital|retained earnings|accumulated deficit|treasury stock|"
            r"deferred compensation|accumulated other comprehensive)\b", label, re.I)]
        equity_amounts = [starting_number(others, signed=True)] + [
            starting_number(others[i + 1:], signed=True) for i in component_lines
        ]
        if any(x is None for x in equity_amounts) or preferred + sum(equity_amounts) != expected_equity // 1000:
            continue
        amount = int(treasury[0][1][1].replace(",", ""))
        if not 0 <= amount < expected_issued:
            continue
        return {"filedIssuedShares": expected_issued, "filedTreasuryShares": amount,
                "filedOutstandingShares": expected_issued - amount, "filedParentEquity": expected_equity,
                "preferredCarryingValue": preferred * 1000, "commonBook": expected_equity - preferred * 1000,
                "issuedDisclosure": blocks[start], "treasuryDisclosure": treasury[0][0],
                "preferredDisclosure": region[claims[0]] if claims else None}
    raise ValueError(f"No closed share and common-equity balance for {ticker} on {period}")


def rational(amount, numerator, denominator):
    result = Fraction(amount * numerator, denominator)
    return {"numerator": result.numerator, "denominator": result.denominator}


def reconcile(ticker, first, last, raw, position, proof):
    current, target = (dict(result, originalBridgeShares=position[side]["shares"]) for result, side in
                       ((first, "formation"), (last, "target")))
    original, observed = [" ".join(blocks) for blocks in raw]
    if ticker == "FFIN":
        if first["filing"]["periodEnd"] == "2014-03-31":
            if not re.search(r"two-for-one stock split.{0,180}distributed on June 2, 2014", original, re.I):
                raise ValueError("First Financial's 2014 split disclosure changed")
            if not re.search(r"two-for-one stock split.{0,180}distributed on June 3, 2019", observed, re.I):
                raise ValueError("First Financial's 2019 split disclosure changed")
        elif not (first["filing"]["periodEnd"] >= "2014-06-30" and last["filing"]["periodEnd"] >= "2019-06-30"):
            raise ValueError("A First Financial share date needs another filing basis review")
        current["sharesInFormationTradingUnits"] = rational(current["filedOutstandingShares"], 1, 1)
        target["sharesInFormationTradingUnits"] = rational(target["filedOutstandingShares"], 1, 2)
    else:
        if not re.search(r"972,806,269\s+138,972,324", original) or not re.search(
                r"shares of common stock will begin trading on a post-split basis.{0,100}May 19, 2014", original, re.I):
            raise ValueError("Synovus's filed pro forma share figure changed")
        if not re.search(r"one-for-seven reverse stock split.{0,220}became effective", proof, re.I):
            raise ValueError("Synovus's dated split completion notice changed")
        current["sharesInFormationTradingUnits"] = rational(138_972_324, 1, 1)
        target["sharesInFormationTradingUnits"] = rational(target["filedOutstandingShares"], 1, 1)
    return {"status": "filing-reconciled", "formation": current, "target": target}
