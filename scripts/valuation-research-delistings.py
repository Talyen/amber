"""Screen public EDGAR Form 25 indexes against the frozen June 2020 portfolio."""

import argparse
from collections import defaultdict
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from zipfile import ZipFile


PILOT = Path("research/valuation/pilots/spy-2020q2")
ARCHIVES = "https://www.sec.gov/Archives"
FORMS = {"25", "25/A", "25-NSE", "25-NSE/A"}


def audit(directory):
    manifest_bytes = (PILOT / "decision-v2/manifest.json").read_bytes()
    registration_bytes = (PILOT / "registration.json").read_bytes()
    uncertainty_bytes = (PILOT / "market-uncertainty-receipt.json").read_bytes()
    manifest, registration, uncertainty = map(json.loads, (manifest_bytes, registration_bytes, uncertainty_bytes))
    decision_hash = sha256(manifest_bytes).hexdigest()
    if (sha256(registration_bytes).hexdigest() != manifest["registrationSha256"]
            or uncertainty["sources"]["decisionManifest"] != decision_hash):
        raise ValueError("The registration or uncertainty receipt belongs to a different decision.")

    def frozen(name):
        content = (PILOT / "decision-v2" / name).read_bytes()
        if sha256(content).hexdigest() != manifest["artifacts"][name]:
            raise ValueError(f"The frozen portfolio input changed: {name}.")
        return content

    decisions = {row["securityId"]: row for row in map(json.loads, frozen("decisions.jsonl").splitlines())}
    eligible = {row["securityId"]: decisions[row["securityId"]]["issuerId"] for row in
                json.loads(frozen("portfolios.json"))["eligible-equal-weight"]["intended"]}
    bounded = {row["securityId"] for row in uncertainty["eligibleEqualWeight"]["boundedPositionsByContribution"]}
    if not bounded <= eligible.keys() or len(eligible) != uncertainty["eligibleEqualWeight"]["holdings"]:
        raise ValueError("The uncertainty receipt and the frozen intended portfolio disagree.")
    issuers = {str(int(issuer)) for issuer in eligible.values()}
    entry, exit_date = (registration[field][:10] for field in ("scheduledEntryAt", "portfolioExitAt"))
    sources, notices = [], defaultdict(dict)
    for year in range(int(entry[:4]), int(exit_date[:4]) + 1):
        for quarter in range(1, 5):
            month = 3 * (quarter - 1) + 1
            if f"{year}-{month + 2:02d}" < entry[:7] or f"{year}-{month:02d}" > exit_date[:7]:
                continue
            source = (directory / f"{year}q{quarter}.zip").read_bytes()
            sources.append({"url": f"{ARCHIVES}/edgar/full-index/{year}/QTR{quarter}/master.zip",
                            "sha256": sha256(source).hexdigest()})
            with ZipFile(BytesIO(source)) as archive, archive.open("master.idx") as index:
                for line in index:
                    fields = line.decode("latin-1").strip().split("|", maxsplit=4)
                    if len(fields) != 5:
                        continue
                    cik, _, form, filed, filename = fields
                    if form in FORMS and cik in issuers and entry <= filed <= exit_date:
                        notices[cik][filename] = {"form": form, "filed": filed, "url": f"{ARCHIVES}/{filename}"}

    matches = {security: sorted(notices.get(str(int(issuer)), {}).values(), key=lambda row: (row["filed"], row["url"]))
               for security, issuer in eligible.items()}
    return {"schemaVersion": 1, "mode": "public SEC issuer-level delisting notice discovery",
            "entry": entry, "exit": exit_date, "decisionManifestSha256": decision_hash,
            "uncertaintyReceiptSha256": sha256(uncertainty_bytes).hexdigest(),
            "runnerSha256": sha256(Path(__file__).read_bytes()).hexdigest(), "indexes": sources,
            "eligibleSecurities": len(eligible), "eligibleIssuers": len(issuers),
            "issuersWithNotices": len(notices), "uniqueMatchingFilings": len({url for filings in notices.values() for url in filings}),
            "eligibleSecuritiesWithNotices": sum(bool(rows) for rows in matches.values()),
            "boundedSecuritiesWithNotices": sum(bool(matches[security]) for security in bounded),
            "boundedSecurities": [{"securityId": security, "notices": matches[security]} for security in sorted(bounded)]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("index_directory", type=Path)
    print(json.dumps(audit(parser.parse_args().index_directory), indent=2))
