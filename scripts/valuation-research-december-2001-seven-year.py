"""Reconstruct seven-year company forecasts starting at the December 2001 close."""

import argparse
import json
from pathlib import Path
import re
import runpy

HERE = Path(__file__).resolve().parent
STUDY = runpy.run_path(str(HERE / "valuation-research-september-2005.py"))
FUNDS = runpy.run_path(str(HERE / "valuation-research-december-1996-five-year.py"))
CRISIS = runpy.run_path(str(HERE / "valuation-research-crisis-seven-year.py"))
READ, HASH, RESEARCH = (STUDY[key] for key in ("READ", "HASH", "RESEARCH"))
REGISTRATION = RESEARCH / "fair-value-december-2001-seven-year-registration.json"
NAME_KEY = FUNDS["OLDER"]["FORM"]["LEGACY"]["name_key"]


def matched_mark(first, second):
    if first is None or second is None:
        return None
    price = STUDY["LEGACY"]["fund_price"](*first)
    if (first[0] <= 200 or second[0] <= 100_000 or abs(price * first[0] - first[1]) > 1
            or abs(price * second[0] - second[1] * 1000) > 500):
        return None
    return price


def freeze(directory, roster_path):
    rules = READ(REGISTRATION)
    start = rules["formation"]
    for name, pin in rules["formationFiles"].items():
        assert HASH((directory / name).read_bytes()) == pin["sha256"], name
    for name, digest in rules["modelFiles"].items():
        assert HASH((RESEARCH / name).read_bytes()) == digest, name
    spy = directory / "spy-september-2001.txt"
    published = re.search(r"FILED AS OF DATE:\s*(\d{8})", spy.read_text(encoding="latin-1"))[1]
    assert published == rules["formationFiles"][spy.name]["filed"].replace("-", "") < start.replace("-", "")
    positions = CRISIS["plain_spy"](spy, 2001)
    ranked = sorted(positions, key=lambda entry: (-entry[2], entry[0]))[:rules["rosterSize"]]
    etrade, vanguard = FUNDS["fund_positions"](directory / "marks")
    roster = READ(roster_path)
    index = STUDY["filings"](directory, start, rules["filingIndexes"])
    names = {}
    for cik, (_, name, _, _) in index.items():
        names.setdefault(STUDY["contemporaneous_key"](name), []).append(cik)
    settings = READ(RESEARCH / "fair-value-earnings-power-registration.json")["model"]
    candidates, excluded = [], []
    for (name, shares, value), source in zip(ranked, roster, strict=True):
        assert (name, shares, value) == tuple(source[key] for key in ("name", "shares", "value"))
        key = NAME_KEY(name)
        if "etradeKey" in source and "vanguardKey" in source:
            alternate = rules["formationFundAliases"].get(key, [key, key])
            assert [source["etradeKey"], source["vanguardKey"]] == alternate, name
            mark = matched_mark(etrade.get(alternate[0]), vanguard.get(alternate[1]))
        else:
            mark = None
        finding = {"name": name, "weight": value}
        chosen = source["filing"]
        if mark is None or source.get("reason"):
            excluded.append(finding | {"reason": source.get("reason") or "two-formation-fund-marks-unconfirmed"})
            continue
        assert mark > 0
        finding["formationClose"] = float(mark)
        if chosen is None or "sha256" not in chosen:
            excluded.append(finding | {"reason": source.get("reason", "original-filing-unavailable")})
            continue
        issuer_key = STUDY["contemporaneous_key"](name)
        assert names[rules["filingIdentityAliases"].get(issuer_key, issuer_key)] == [chosen["cik"]], name
        candidate, exclusion = STUDY["prepare_company"](directory, rules, name, key, mark, finding,
                                                        chosen, index, settings)
        if exclusion is None:
            candidates.append(candidate)
        else:
            excluded.append(exclusion)
    assert len({row["issuerId"] for row in candidates}) == len(candidates)
    included, peer_count = STUDY["prepare_forecasts"](start, candidates, excluded)
    assert len(included) + len(excluded) == len(ranked)
    return {"formation": start, "terminal": rules["terminal"], "registrationSha256": HASH(REGISTRATION.read_bytes()),
            "rosterSha256": HASH(roster_path.read_bytes()), "rosterSize": len(roster), "peerCount": peer_count,
            "included": included, "excluded": excluded}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("formation_sources", type=Path)
    parser.add_argument("roster", type=Path)
    args = parser.parse_args()
    result = freeze(args.formation_sources, args.roster)
    print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
