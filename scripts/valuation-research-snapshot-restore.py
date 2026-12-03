"""Verify a Snapshot 0 backup with the tracked manifest, without opening reserved outcomes."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path, PurePosixPath
import re
import tarfile


ROOT = Path("research/valuation")
SNAPSHOT = ROOT / "snapshots" / "snapshot-0"
OBJECT = re.compile(r"objects/([a-f0-9]{64})")


def digest(raw):
    return sha256(raw).hexdigest()


def restore(archive):
    registered = json.loads((SNAPSHOT / "backup.json").read_bytes())
    bytes_ = archive.read_bytes()
    if (len(bytes_), digest(bytes_)) != (registered["bytes"], registered["sha256"]):
        raise ValueError("The backup does not match the originally recorded archive")
    manifest_bytes = (SNAPSHOT / "manifest.json").read_bytes()
    manifest = json.loads(manifest_bytes)
    history = json.loads((ROOT / "history.json").read_bytes())
    protected = {row["digest"] for row in history["reservations"].values() if row["status"] != "spent" and row.get("digest")}
    objects, archived_history = {}, {}
    with tarfile.open(fileobj=BytesIO(bytes_), mode="r:gz") as package:
        for file in package.getmembers():
            name = PurePosixPath(file.name)
            if name.is_absolute() or ".." in name.parts:
                raise ValueError(f"Unexpected backup path {name}")
            if file.isdir() or (file.isfile() and name.name.startswith("._")):
                continue
            if not file.isfile():
                raise ValueError(f"Unexpected member type for {name}")
            object_name = OBJECT.fullmatch(str(name))
            if object_name:
                expected = object_name[1]
                if expected in protected:
                    raise ValueError("A protected outcome cannot be restored through the snapshot verifier")
                raw = package.extractfile(file).read()
                if expected in objects or digest(raw) != expected:
                    raise ValueError(f"Invalid content-addressed member {name}")
                objects[expected] = raw
                continue
            if name.parts[0] != "archive":
                raise ValueError(f"Unregistered backup member {name}")
            relative = str(PurePosixPath(*name.parts[1:]))
            expected = history["artifacts"].get(relative)
            if expected is None or expected in protected or relative in archived_history:
                raise ValueError(f"Unexpected or protected historical member {name}")
            raw = package.extractfile(file).read()
            if digest(raw) != expected:
                raise ValueError(f"Historic evidence changed: {name}")
            archived_history[relative] = expected

    references = {manifest["code"]["captureScript"], manifest["inputs"]["sha256"], manifest["deployedIndex"]["sha256"]}
    for group in ("checkout", "deployment", "deployedProductSources"):
        references.update(manifest["code"][group].values())
    if not references <= objects.keys():
        raise ValueError("The backup omitted a required Snapshot 0 object")
    for name, expected in manifest["artifacts"].items():
        if PurePosixPath(name).name != name or digest((SNAPSHOT / name).read_bytes()) != expected:
            raise ValueError(f"The tracked Snapshot 0 output changed: {name}")
    inputs = json.loads(objects[manifest["inputs"]["sha256"]])["companies"]
    published = json.loads(objects[manifest["deployedIndex"]["sha256"]])
    ledger = (SNAPSHOT / "forecasts.jsonl").read_bytes().splitlines()
    if not len(inputs) == len(published) == len(ledger) == manifest["rows"]:
        raise ValueError("The restored snapshots and forecast ledger have different rosters")

    return {"schemaVersion": 1, "scope": "baseline backup restore verification",
            "archiveSha256": registered["sha256"], "archiveBytes": registered["bytes"],
            "trackedManifestSha256": digest(manifest_bytes), "restoredSecurities": len(inputs),
            "verifiedSnapshotObjects": len(references), "verifiedContentAddressedObjects": len(objects),
            "verifiedHistoricalMembers": len(archived_history), "verifiedHistoricalPaths": sorted(archived_history),
            "trackedArtifactsSha256": manifest["artifacts"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    print(json.dumps(restore(parser.parse_args().archive), sort_keys=True, indent=2))
