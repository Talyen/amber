"""Retain an exact-session copy of the anonymous CTA end-of-day archive."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
import gzip
from hashlib import sha256
from http.client import HTTPException
import json
from os import link
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.request import Request, urlopen


CHUNK_BYTES = 4 * 1024 * 1024
LEGACY_COLUMNS = (b"MsgCat,MsgType,Network,SeqNum,OutputTime,Symbol,Suffix,PartId,PrClsDate,"
                  b"HighPrice,LowPrice,LastPrice,TotVolume,")


def download_cta(directory, day, full=False):
    compact = day.strftime("%Y%m%d")
    url = f"https://ftp.nyse.com/cts_summary_files/CTA.Summary.EODSUM.{compact}.csv"
    output = directory / f"{compact}.csv.gz"
    receipt = directory / f"{compact}.cta-source.json"

    if receipt.exists():
        saved = json.loads(receipt.read_bytes())
        raw = gzip.decompress(output.read_bytes())
        if saved["url"] != url or saved["sha256"] != sha256(raw).hexdigest() or saved["uncompressedBytes"] != len(raw):
            raise ValueError("The existing CTA receipt and archive disagree.")
        return saved

    def fetch_range(first, last):
        headers = {"Range": f"bytes={first}-{last}", "Accept-Encoding": "identity"}
        with urlopen(Request(url, headers=headers), timeout=25) as response:
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", response.headers.get("Content-Range", ""))
            if response.status != 206 or not match or response.headers.get("Content-Encoding", "identity") != "identity":
                raise ValueError("The exact CTA file byte range was not returned.")
            returned_first, returned_last, total = map(int, match.groups())
            expected_last = min(total - 1, last)
            if (returned_first, returned_last) != (first, expected_last) or returned_last < returned_first:
                raise ValueError("CTA delivered noncontiguous archive bytes.")
            limit = expected_last - first + 1
            raw = response.read(limit + 1)
            etag, modified = response.headers.get("ETag"), response.headers.get("Last-Modified")
            if len(raw) != limit or not etag or not modified:
                raise ValueError("CTA range body or immutable-source headers are incomplete.")
        return (total, etag, modified), raw

    def validate_header(raw):
        first_line, columns, _ = raw.split(b"\n", 2)
        report = first_line.decode("ascii").split()
        report_date = datetime.strptime(" ".join([*report[1:3], report[5]]), "%b %d %Y").date()
        if report_date != day or not (b"primaryListingMarketPartiId" in columns or columns.startswith(LEGACY_COLUMNS)):
            raise ValueError("The CTA file header does not match the requested exchange session.")

    with TemporaryDirectory(prefix=".cta-", dir=directory) as temporary:
        staging = Path(temporary)
        compressed = staging / output.name
        digest = sha256()

        def fetch_piece(offset):
            return fetch_range(offset, offset + CHUNK_BYTES - 1)

        count = 0
        with compressed.open("xb") as handle:
            with gzip.GzipFile(filename="", fileobj=handle, mode="wb", mtime=0) as stream:
                if full:
                    with urlopen(Request(url, headers={"Accept-Encoding": "identity"}), timeout=35) as response:
                        total = int(response.headers.get("Content-Length", "0"))
                        etag = response.headers.get("ETag")
                        modified = response.headers.get("Last-Modified")
                        if response.status != 200 or not total or not etag or not modified or response.headers.get(
                                "Content-Encoding", "identity") != "identity":
                            raise ValueError("CTA did not return the exact file and immutable-source headers.")
                        validator = total, etag, modified
                        for block in iter(lambda: response.read(CHUNK_BYTES), b""):
                            if count == 0:
                                validate_header(block)
                            stream.write(block)
                            digest.update(block)
                            count += len(block)
                            raw = block
                else:
                    validator, raw = fetch_range(0, CHUNK_BYTES - 1)
                    validate_header(raw)
                    stream.write(raw)
                    digest.update(raw)
                    count = len(raw)
                    with ThreadPoolExecutor(max_workers=3) as pool:
                        for identity, raw in pool.map(fetch_piece, range(count, validator[0], CHUNK_BYTES)):
                            if identity != validator:
                                raise ValueError("CTA changed the source file during the transfer.")
                            stream.write(raw)
                            digest.update(raw)
                            count += len(raw)
        if count != validator[0] or not raw.endswith(b"\n"):
            raise ValueError("The CTA archive did not end on a complete record.")
        pin = {
            "url": url, "uncompressedBytes": count, "sha256": digest.hexdigest(),
            "sourceEtag": validator[1], "sourceLastModified": validator[2],
            "observedAt": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
        }
        if not output.exists():
            link(compressed, output)
        else:
            previous = gzip.decompress(output.read_bytes())
            if len(previous) != pin["uncompressedBytes"] or sha256(previous).hexdigest() != pin["sha256"]:
                raise ValueError("A retained CTA file disagrees with the current official download.")
        manifest = staging / receipt.name
        manifest.write_text(json.dumps(pin, indent=2) + "\n")
        link(manifest, receipt)
    return pin


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("day", type=date.fromisoformat)
    parser.add_argument("--full", action="store_true", help="stream the full public file in one request")
    args = parser.parse_args()
    try:
        try:
            result = download_cta(args.directory, args.day, full=args.full)
        except HTTPError as error:
            if args.full or error.code != 503 or error.headers.get("Retry-After"):
                raise
            result = download_cta(args.directory, args.day, full=True)
        print(json.dumps(result, indent=2))
    except (HTTPException, OSError, ValueError) as error:
        parser.exit(1, f"CTA archive could not be retained for {args.day}: {error}\n")
