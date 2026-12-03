"""Screen public filing-based split leads against the original-filing review."""

import argparse
from collections import defaultdict
from datetime import date
from hashlib import sha256
import json
from math import isclose
from pathlib import Path

import duckdb


PILOT = Path("research/valuation/pilots/spy-2020q2")
SOURCE = "https://huggingface.co/datasets/ZipLime/corporate-actions"
REVISION = "0073c0656328bf17ad6dd8e52c13272953e37b63"
SOURCE_SHA256 = "3fe51d8fcf9890c006b74ddc50f254d7b8177c13f4e0202ff3aba0b899260b93"
POLICY_SHA256 = "f419bf42042e18d8ffa45d7ce20e0c21347ae79d41150715e972ac095bff8954"


def pinned(path, digest):
    raw = path.read_bytes()
    if sha256(raw).hexdigest() != digest:
        raise ValueError(f"Pinned evidence changed: {path}")
    return raw


def audit(source):
    pinned(source, SOURCE_SHA256)
    policy = json.loads(pinned(PILOT / "fundamental-cash-alignment-policy.json", POLICY_SHA256))
    frozen = PILOT / "decision-v2"
    manifest = (frozen / "manifest.json").read_bytes()
    artifacts = json.loads(manifest)["artifacts"]
    decisions = {
        row["securityId"]: row["issuerId"]
        for row in map(json.loads, pinned(frozen / "decisions.jsonl", artifacts["decisions.jsonl"]).splitlines())
    }
    portfolios = json.loads(pinned(frozen / "portfolios.json", artifacts["portfolios.json"]))
    eligible = {decisions[row["securityId"]] for row in portfolios["eligible-equal-weight"]["intended"]}
    with duckdb.connect() as query:
        query.execute("SET timezone = 'UTC'")
        rows = query.execute(
            "SELECT cik, ratio, detected_after::date, detected_before::date FROM read_parquet(?)",
            [str(source)],
        ).fetchall()
    by_issuer = defaultdict(list)
    for issuer, ratio, after, before in rows:
        by_issuer[issuer].append((ratio, after, before))
    reference = policy["verifiedSplits"]
    ratios, enclosing = 0, 0
    for split in reference:
        event = date.fromisoformat(split["date"])
        matches = [(after, before) for ratio, after, before in by_issuer.get(split["issuerId"], [])
                   if isclose(ratio, split["factor"], rel_tol=0, abs_tol=0.0001)]
        ratios += bool(matches)
        enclosing += any(after and before and after <= event <= before for after, before in matches)
    start = date.fromisoformat(json.loads(manifest)["decisionAt"][:10])
    end = date.fromisoformat(policy["splitArchiveThrough"])
    return {
        "schemaVersion": 1,
        "mode": "public filing-based split lead coverage",
        "source": SOURCE,
        "sourceRevision": REVISION,
        "sourceSha256": SOURCE_SHA256,
        "referencePolicySha256": POLICY_SHA256,
        "decisionManifestSha256": sha256(manifest).hexdigest(),
        "runnerSha256": sha256(Path(__file__).read_bytes()).hexdigest(),
        "sourceSplitRows": len(rows),
        "referenceSplits": len(reference),
        "referenceIssuers": len({split["issuerId"] for split in reference}),
        "matchingRatios": ratios,
        "matchingRatiosWithWindowEnclosingEffectiveDate": enclosing,
        "eligibleIssuers": len(eligible),
        "eligibleIssuersWithAnySplitLead": len(eligible & by_issuer.keys()),
        "eligibleIssuersWithDatedLeadOverlapping": {
            "from": start.isoformat(),
            "through": end.isoformat(),
            "issuers": sum(any(after and before and after <= end and before >= start
                               for _, after, before in by_issuer.get(issuer, [])) for issuer in eligible),
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source_parquet", type=Path)
    print(json.dumps(audit(parser.parse_args().source_parquet), indent=2))
