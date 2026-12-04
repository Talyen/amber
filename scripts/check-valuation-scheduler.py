"""Check the local macOS valuation scheduler without starting any jobs."""

import argparse
import json
import os
import subprocess
import sys
from collections import Counter
from functools import lru_cache
from pathlib import Path


ARCHIVE = Path(__file__).resolve().parents[1] / ".valuation-backtest"
DEFAULT_CONFIG = Path.home() / "Library/Application Support/Amber Valuation Research/jobs.json"
PINS = {
    "product-fallback-dispatch-runtime": "3d0e42efb32e5196ca8fd7a8db473a9a0dec3e84",
    "product-market-holding-runtime": "a278633f3c8035ef18187b6e945583e96afe0cba",
    "product-research-runtime": "72c7433c379b3b07b9870f228cb753446611219f",
    "public-benchmark-runtime": "139219b8943f7bf5e222adeb0ce3609dff8eb358",
    "public-market-holding-runtime": "167af3b98715105c571dc21ab65d9b20d89e7542",
    "public-shadow-backup-runtime": "b501739fc8ebad5489f901e956acb5e079bccbab",
    "public-shadow-runtime-calibration": "fd04cbb1025be1ce1b5de30f2e6ccee3e95686e6",
    "public-shadow-runtime-fundamentals": "4335ce2ffe1585088fe8048bc15559b997120cb2",
    "public-shadow-runtime-recurring-hosted": "25462411033a94d3b9344273233927cfdcc37d33",
    "research-runtime-shared-market-capture": "67dd4b6507dff79fe1b8292ef8b507a253d01479",
}


# The dispatcher's source and the product runner it invokes have separate approved revisions.
JOB_RUNTIMES = {
    "delisting-indexes": "product-research-runtime",
    "market-split-snapshots": "product-market-holding-runtime",
    "product-fallback": "research-runtime-shared-market-capture",
    "product-fundamentals": "research-runtime-shared-market-capture",
    "product-holding-monthly": "public-market-holding-runtime",
    "public-holding-monthly": "public-market-holding-runtime",
    "public-benchmark-monthly": "public-benchmark-runtime",
    "public-shadow-2026q4": "public-shadow-runtime-recurring-hosted",
    "public-shadow-recurring": "public-shadow-runtime-recurring-hosted",
    "public-shadow-backup": "public-shadow-backup-runtime",
    "public-shadow-fundamentals": "public-shadow-runtime-calibration",
    "exchange-calendar": "public-shadow-runtime-fundamentals",
}
PREFIX = "com.amberstocks.research-"


@lru_cache(maxsize=None)
def check_runtime(path):
    pin = PINS.get(path.name)
    if not path.is_dir():
        return f"missing runtime directory {path}"
    if path.parent != ARCHIVE or not pin:
        return f"unrecognized runtime {path}"
    result = subprocess.run(
        ["git", "--no-optional-locks", "-C", str(path), "rev-parse", "--show-toplevel", "HEAD"],
        capture_output=True, text=True,
    )
    if result.returncode or result.stdout.splitlines() != [str(path), pin]:
        return f"{path} must be a worktree at {pin}"
    return None


def check_job(job):
    cwd = Path(job["WorkingDirectory"])
    args = job["ProgramArguments"]
    if not isinstance(args, list) or not args or not all(isinstance(arg, str) for arg in args):
        raise ValueError("expected a nonempty ProgramArguments array of strings")
    errors = []
    name = job["Label"].removeprefix(PREFIX)
    if cwd.name != JOB_RUNTIMES.get(name):
        errors.append(f"unexpected working directory {cwd}")
    runtime_error = check_runtime(cwd)
    if runtime_error:
        errors.append(runtime_error)

    # These launchd definitions run lockf -k -t 0 LOCK INTERPRETER [options] SCRIPT ...
    if args[:4] != ["/usr/bin/lockf", "-k", "-t", "0"] or len(args) < 7:
        return errors + ["unrecognized lockf launch arguments"]
    for executable in (Path(args[0]), Path(args[5])):
        if not executable.is_file() or not os.access(executable, os.X_OK):
            errors.append(f"missing or non-executable launcher {executable}")
    entry = next((arg for arg in args[6:] if not arg.startswith("-")), "")
    script = (cwd / entry).resolve()
    if not entry or not script.is_file() or not os.access(script, os.R_OK):
        errors.append(f"missing or unreadable entry point {script}")
    expected_dir = {
        "product-fallback": ARCHIVE / "product-fallback-dispatch-runtime/scripts",
        "exchange-calendar": ARCHIVE / "prospective-exchange-calendar-watch",
    }.get(name, cwd / "scripts")
    if script.parent != expected_dir:
        errors.append(f"unexpected entry point location {script}")
    elif script.is_relative_to(ARCHIVE):
        owner = script.relative_to(ARCHIVE).parts[0]
        if owner in PINS and ARCHIVE / owner != cwd:
            problem = check_runtime(ARCHIVE / owner)
            if problem:
                errors.append(problem)
    if name in ("product-fallback", "product-fundamentals") and entry:
        # Both commands take MODE RUNTIME COMMIT STATE after the script name.
        operands = args[args.index(entry, 6) + 1:]
        if len(operands) != 4 or Path(operands[1]) != cwd or operands[2] != PINS.get(cwd.name):
            errors.append("command-line capture pin differs from the working-directory pin")
    return errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    jobs = json.loads(parser.parse_args().config.read_text())
    if not isinstance(jobs, list) or not jobs:
        raise ValueError("expected a nonempty list of jobs")
    labels = Counter()
    failures = []
    for index, job in enumerate(jobs, 1):
        label = f"job {index}"
        try:
            if not isinstance(job, dict) or not isinstance(job.get("Label"), str):
                raise ValueError("missing job label")
            label = job["Label"]
            labels[label] += 1
            failures.extend(f"{label}: {error}" for error in check_job(job))
        except (KeyError, TypeError, ValueError, OSError) as error:
            failures.append(f"{label}: {error}")
    failures.extend(f"missing job {PREFIX}{name}" for name in JOB_RUNTIMES if PREFIX + name not in labels)
    failures.extend(f"duplicate job label {label}" for label, count in labels.items() if count > 1)
    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    print(f"Verified working directories, entry points and runtime pins for {len(jobs)} jobs.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError) as error:
        sys.exit(str(error))
