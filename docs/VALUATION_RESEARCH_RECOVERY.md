# Recover the company valuation research

A portable private filesystem package contains the research source snapshot, update patch, content-addressed archive objects and custody handoff. Preserve the package and use a single writer for each authoritative ledger. Copy the complete directory when moving to another runner.

For a read-only check from Amber main, install the project dependencies and the pinned Python packages in `scripts/valuation-research-replay-requirements.txt`. Run `VALUATION_PYTHON=/path/to/python pnpm valuation:offline-review /path/to/private-package`. The command checks the package digest and verifies all six registered forecasts in a temporary checkout. It uses the filesystem archive.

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

To refresh the published model, use a qualified public-source packet as described in [Five-year company valuation](OPERATING_VALUATION.md).
