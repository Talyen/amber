# Recover the company valuation research

The archived valuation studies live in a portable private filesystem package containing the source snapshot, update patch, content-addressed archive objects, and custody handoff. Copy the entire directory when moving between machines, and keep one writer per authoritative ledger.

Production valuation refreshes do not need this package; see [Amber's standard valuation](OPERATING_VALUATION.md#publication-and-recovery).

## Prerequisites and environment

You need Node 24, Python 3.11, Git, pnpm, and the pinned Python packages from `scripts/valuation-research-replay-requirements.txt`.

Set two environment variables for the commands below:

- `VALUATION_PYTHON`: path to the Python 3.11 interpreter with the replay packages installed.
- `AMBER_RESEARCH_PACKAGE`: path to the private package directory. If omitted, commands auto-discover a single `portable-company-research-*` directory under `.valuation-backtest/`.

## Read-only verification from Amber `main`

Run these from a normal Amber checkout to check the package without modifying it:

- **Verify package digest and all 6 registered forecasts:**
  ```sh
  pnpm valuation:offline-review /path/to/private-package
  ```
- **Replay full historical models against frozen receipts and cached inputs:**
  ```sh
  pnpm valuation:verify-models --package /path/to/private-package
  ```
  Optional flags: `--archive-inventory`, `--export-cache <dir>`, and `--export-forecast-cache <dir>` (export paths resolve from your current directory).
- **Inspect registered forecast digests or outcomes:**
  ```sh
  pnpm valuation:company-outcomes december-2021 --forecast-inventory
  ```
  `pnpm valuation:company-outcomes`, `pnpm valuation:company-outcome-review`, and their Python drivers all use `AMBER_RESEARCH_PACKAGE` (or the auto-discovered directory). Existing local research JSON files take precedence over packaged files, and relative paths resolve from your calling directory. To point at an existing object store instead of a full offline bundle, only `SHA256SUMS`, `source-base.tar.gz`, and `operating-model.patch.gz` are required in the package directory.

## Restore a writable research checkout

Restore the original checkout to run study-specific `scripts/valuation-research-*.py` challengers or diagnostics (including the 1996 to 2012 studies, December 2020 formation, June 2021 price audit, and historical scorecards):

```sh
: "${RESEARCH_PACKAGE:?Set an absolute path to the private package}"
(cd "$RESEARCH_PACKAGE" && shasum -a 256 -c SHA256SUMS)
mkdir research-checkout
tar -xzf "$RESEARCH_PACKAGE/source-base.tar.gz" -C research-checkout
git -C research-checkout init
gzip -dc "$RESEARCH_PACKAGE/operating-model.patch.gz" | git -C research-checkout apply
cd research-checkout
pnpm install --frozen-lockfile
python3.11 -m venv .valuation-backtest/recovery-python
.valuation-backtest/recovery-python/bin/python -m pip install -r scripts/valuation-research-replay-requirements.txt
export VALUATION_PYTHON="$PWD/.valuation-backtest/recovery-python/bin/python"
export AMBER_RESEARCH_ARCHIVE_MODE=local
export AMBER_RESEARCH_ARCHIVE_CACHE="$RESEARCH_PACKAGE/cache"
handoff=$(jq -er .archiveSha256 "$RESEARCH_PACKAGE/handoff.json")
ledger=$(jq -er .ledgerSha256 "$RESEARCH_PACKAGE/handoff.json")
pnpm valuation:company-review-handoff restore "$handoff" "$ledger" "$PWD/.valuation-backtest/recovered-company-review"
export AMBER_RESEARCH_AUTHORITATIVE_STORE="$PWD/.valuation-backtest/recovered-company-review/authoritative"
pnpm valuation:company-outcome-review --verify-forecasts --summary
```

- **Archive modes:** `AMBER_RESEARCH_ARCHIVE_MODE=local` writes new objects to the filesystem cache without Neon. Use `offline` for strictly read-only replay.
- **Portability:** Keep the cache, current handoff, ledger, and capture directories together when moving to another runner. The restored checkout includes the original research runbook and records.

## Offline diagnostics

Four standalone Node 24 scripts live in `research/valuation/offline-diagnostics`. Each takes the restored checkout path as its first argument:

| Script | Additional arguments |
| --- | --- |
| `issuer-size.mjs` | Frozen development archive listed in `research/valuation/history.json` |
| `filing-context.mjs` | September 2023 formation directory and its shortlist JSON |
| `split-invariance.mjs` | September 2023 formation directory, shortlist JSON, frozen ledger JSON, and output path |
| `split-trim.mjs` | Same arguments as `split-invariance.mjs` |

Both split diagnostics verify the original ledger and market-evidence digests before scoring.

## Check the local scheduler

Before retiring a research worktree or after restoring the local Mac scheduler, run:

```sh
pnpm valuation:check-scheduler
```

It validates `jobs.json` paths, entry points, and Git HEAD pins against `scripts/check-valuation-scheduler.py` (exiting with status 1 on mismatch). Pass `--config /path/to/jobs.json` to test a candidate config before installing it, and update the pins in `scripts/check-valuation-scheduler.py` when activating a new runtime revision.
