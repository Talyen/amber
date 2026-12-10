# Recover the company valuation research

A portable private filesystem package contains the research source snapshot, update patch, content-addressed archive objects and custody handoff. Preserve the package and use a single writer for each authoritative ledger. Copy the complete directory when moving to another runner.

For a read-only check from Amber main, install the project dependencies and the pinned Python packages in `scripts/valuation-research-replay-requirements.txt`. Run `VALUATION_PYTHON=/path/to/python pnpm valuation:offline-review /path/to/private-package`. The command checks the package digest and verifies all six registered forecasts in a temporary checkout. It uses the filesystem archive.

Run `pnpm valuation:verify-models --package /path/to/private-package` for the full historical model replay. The verifier restores the historical study drivers and uses this checkout’s maintained implementations. It compares their results against the package’s frozen registrations, receipts and cached source objects in a temporary directory. Set `VALUATION_PYTHON` to the interpreter with the replay dependencies. You can also select the package with `AMBER_RESEARCH_PACKAGE`. With neither option, the command looks for a single `portable-company-research-*` directory under `.valuation-backtest/`.

The same command accepts `--archive-inventory`, `--export-cache <directory>` and `--export-forecast-cache <directory>`. Export destinations are relative to the directory where you invoke the command. For a single historical challenger or diagnostic, restore the checkout below and run its original `scripts/valuation-research-*.py` command there. That checkout contains the study-specific registrations and reference results. This includes the 1996–2012 studies, the December 2020 formation, the June 2021 price audit, and the historical calendar and issuer-accuracy scorecards.

The `valuation:company-outcomes` and `valuation:company-outcome-review` commands and their historical Python study scripts use the same verified package. Set `AMBER_RESEARCH_PACKAGE` to its directory, or keep one `portable-company-research-*` directory under `.valuation-backtest/`. The drivers load their registered inputs alongside current Amber implementations. Existing local research JSON files take precedence, including the current custody history. Relative capture and output paths resolve from the calling directory. These commands honor the caller's archive mode, cache and authoritative store. To use an existing object store, the study launcher needs only the trusted `SHA256SUMS`, `source-base.tar.gz` and `operating-model.patch.gz` in the package directory. Full offline verification checks every listed object.

For example, `pnpm valuation:company-outcomes december-2021 --forecast-inventory` prints the registered object digests. A restored writable checkout can run the original drivers directly for repeated studies.

To restore a writable research checkout, use Node 24, Python 3.11, Git and pnpm. Set the package path on the receiving machine.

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

Local archive mode saves new objects to the chosen filesystem cache and can run without Neon. Read-only offline replay uses `AMBER_RESEARCH_ARCHIVE_MODE=offline`. Keep the cache, current handoff, ledger and capture directories together for the next runner. The restored source snapshot contains the detailed research runbook and original records.

The published model refreshes through the hosted workflow described in [Amber's standard valuation](OPERATING_VALUATION.md#publication-and-recovery); this research package is not needed for it.

## Check the local scheduler

Run `pnpm valuation:check-scheduler` on the Mac before retiring a research worktree or after restoring the scheduler. It reads the installed `jobs.json`, verifies the working directories and entry points, and compares Git HEADs with the scheduler runtime pins. A failed check lists the affected jobs and exits with status 1. Use `--config /path/to/jobs.json` to check a candidate configuration before installing it. Update the pins in `scripts/check-valuation-scheduler.py` when activating a new runtime revision.

Four additional offline diagnostics are in `research/valuation/offline-diagnostics`. Each takes the path to the restored research checkout as its first argument. Run them with Node 24. The issuer-size report takes the frozen development archive listed in `research/valuation/history.json`. The filing-context report takes the September 2023 formation directory and its shortlist JSON. The two split screens take the same directory and shortlist, followed by the frozen ledger JSON and a destination for the result. Both check the original ledger and market-evidence digests before scoring.
