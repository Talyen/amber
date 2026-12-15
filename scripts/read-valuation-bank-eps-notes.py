"""Locate original filing notes that explicitly identify the common EPS numerator."""

import gzip
from hashlib import sha256
from html import unescape
import json
from pathlib import Path
import re
import sys


HEADING = re.compile(
    r"(?:(?:note\s+\d+[.\-:–\u2014]?|\d+[.\-:–\u2014]|[a-z]\.)\s*)?"
    r"(?:(?:basic and diluted )?(?:earnings|net income|income|loss)(?:\s*\(loss\))?\s+per\s+(?:common\s+)?share|per share data)"
    r"(?:\s+\(?(?:continued|cont\.?)[)]?)?[.:]?", re.I,
)
NEXT_NOTE = re.compile(r"^(?:note\s+\d+\s*[.:\-–\u2014]?|\d+[.:])\s+\D", re.I)
NO_ADJUSTMENT = re.compile(
    r"\b(?:there (?:were|are) no adjustments? to (?:the )?net (?:income|loss)|"
    r"no adjustments? (?:were|are) (?:made|necessary) to (?:the )?net (?:income|loss))"
    r"(?:\s*\(loss\))?(?:,\s*the numerator,)? for (?:the )?purposes? of (?:computing|calculating)"
    r" (?:basic )?(?:earnings|income|loss) per (?:common )?share\b", re.I,
)
BASIC_NUMERATOR = re.compile(
    r"\bbasic (?:earnings|income|loss)(?:\s*\(loss\))? per (?:common )?share"
    r"(?:\s*\(eps\)|, or eps,)? (?:is|are) (?:computed|calculated|determined) by dividing net (?:income|loss)"
    r"(?:\s*\(loss\))? by (?:the )?(?:weighted[ -])?average (?:number of )?(?:common shares|shares of common stock)\b", re.I,
)
NUMERATOR_ROW = re.compile(
    r"\bnumerator for (?:both )?basic(?: and diluted)? earnings per (?:common )?share:\s+net (?:income|loss)\s+"
    r"[\s\d,.$()\-–\u2014]+\s+denominator(?: for [^:]{1,90})?:", re.I,
)
PREFERRED = re.compile(r"\bpreferred (?:stock|share|dividend)", re.I)
ALLOCATION = re.compile(r"\b(?:participating securit|(?:two|dual).class method|income allocation)", re.I)
NO_PARTICIPATION = re.compile(r"\b(?:there are no .*?participating securities|outstanding unvested stock awards are not participating securities)\b", re.I)


def visible_blocks(raw):
    body = raw.decode("utf-8", errors="replace")
    body = re.sub(r"<!--.*?-->|<(script|style|ix:header|ix:hidden)\b[^>]*>.*?</\1\s*>", "", body, flags=re.I | re.S)
    body = re.sub(r"</?(?:span|font|b|i|em|strong|sup|ix:nonfraction|ix:nonnumeric)\b[^>]*>", "", body, flags=re.I)
    pieces = re.split(r"</?(?:div|p|tr|td|th|h[1-6]|br)\b[^>]*>", body, flags=re.I)
    return [block for piece in pieces if (block := " ".join(unescape(re.sub(r"<[^>]*>", " ", piece)).split()))]


def find_note_evidence(raw):
    blocks = visible_blocks(raw)
    found = []
    for index, heading in enumerate(blocks):
        if not HEADING.fullmatch(heading):
            continue
        paragraphs = []
        length = 0
        for block in blocks[index + 1:index + 150]:
            if NEXT_NOTE.match(block) or length >= 3_500:
                break
            length += len(block)
            paragraphs.append(block)
        section = " ".join(paragraphs)[:3_500]
        explicit = NO_ADJUSTMENT.search(section)
        tagged = NUMERATOR_ROW.search(section)
        formula = None if PREFERRED.search(section) or (ALLOCATION.search(section) and not NO_PARTICIPATION.search(section)) else BASIC_NUMERATOR.search(section)
        match = explicit or tagged or formula
        if not match:
            continue
        years = sorted(set(re.findall(r"\b(?:19|20)\d{2}\b", section)))
        if not years:
            continue
        found.append({"heading": heading, "rule": "no-net-income-adjustment" if explicit else
                      "net-income-only-numerator-row" if tagged else "basic-eps-divides-net-income",
                      "years": years, "excerpt": " ".join(match[0].split()[:22]),
                      "sectionSha256": sha256(section.encode()).hexdigest()})
    return found


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit("Usage: read-valuation-bank-eps-notes.py ORIGINAL_HTML_GZIP...")
    results = {}
    for name in sys.argv[1:]:
        path = Path(name)
        original = gzip.decompress(path.read_bytes())
        results[path.name.removesuffix(".html.gz")] = {
            "originalSha256": sha256(original).hexdigest(), "notes": find_note_evidence(original),
        }
    print(json.dumps(results))
