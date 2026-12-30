# Working on Amber

Amber is a Next.js app on Vercel (Neon Postgres, Drizzle) for fundamental stock analysis built from SEC filings. The [README](README.md) covers local setup, the CI check suite and a map of the documentation; [docs/](docs/) holds the valuation method ([Amber's standard valuation](docs/OPERATING_VALUATION.md)) and research records.

## Working style and communication

- **Verify before changing.** Read the relevant code, data and tests before editing. Keep changes scoped to the task and fix root causes rather than patching symptoms or weakening assertions.
- **Keep numbers and prose honest.** Never guess or fabricate financial figures, filing details or test results. Distinguish verified facts from hypotheses, state skipped checks and why, and flag conflicting sources with which one governs.
- **Be direct and concise.** Lead with the outcome, concrete references (files, commit SHA, deployment URL) and what you verified. Skip play-by-play narration of routine reads or commands.
- **Avoid middle dots and em dashes** throughout the repository, including code, UI copy, documentation and commit messages.

## UI, charts and valuation changes

- Before changing or reviewing anything visible, use the `design-judgment` skill. Designing Amber wins where they differ.
- Follow [Designing Amber](docs/DESIGN.md) for UI, UX, charts and product copy. Let the data and controls explain the interaction, reveal detail when it becomes useful, and keep material caveats visible.
- For changes to a chart or valuation display, trace one representative company and period from the source data to the displayed value. Check the units, date and rounding, then check what the user sees when a required input is missing.
- When a change alters a documented behavior, command, schedule or public field, update the [README](README.md) or the authoritative doc in the same commit.

## Verification

- Reuse passing checks while their inputs stay unchanged, and batch related edits before re-running full suites. Investigate further when a result is inconsistent or a change risks stored data.
- The [CI Checks](.github/workflows/checks.yml) workflow runs on pull requests and pushes to `main`. Before pushing to `main`, run `pnpm lint`, `pnpm typecheck` and `pnpm test`, plus the parts of the README suite your change touches:
  - `pnpm test:python` for filing parsers, valuation research and the Python client.
  - `pnpm build:fixture && pnpm test:browser` for pages, routes, agent discovery endpoints and client behavior.
  - Postgres (`AMBER_TEST_POSTGRES_URL`, which also enables the simulated Resend Sunday Signal checks) from the [README](README.md) for schema, concurrency or Sunday Signal email changes.

## Autonomy and git workflow

- Run the scripts, checks and git commands needed to complete an authorized task yourself using existing commands and connected credentials. Never leave routine commands for the user to run manually. Hand work back only when progress requires access the owner must grant, a product decision outside the agreed scope, or approval for a destructive operation.
- **Standing git approval.** The owner has approved this in advance for every agent and task here: commit, push to `main` (even when a session or tool assigns you a working branch), open and merge pull requests when one helps, and delete branches you created once merged. Do not ask before these steps or end by offering them; execute and report what you did.
- **Landing on `main`.** Finished work belongs on `main`. Once checks pass, fetch, rebase unpushed commits (or merge if `main` has moved), fast-forward `main`, push and remove the working branch. Confirm CI passes for the pushed commit, and fix or revert your change if it does not.
- **Main checkout.** Other sessions start from the main checkout, so keep it current. After pushing from a worktree, run `git merge --ff-only origin/main` there if it is on `main` with no uncommitted changes. Otherwise leave it alone and say so in your report.
- **Boundaries.** Ask before force-pushing, rewriting pushed history on `main`, or deleting work you did not create. Leave the `valuation-data` branch to its workflow. Hold a push when the owner asks to wait or the work is unfinished.

## Database migrations

- Put production schema changes in reviewed, versioned SQL in `drizzle/` with an idempotent apply and a verification step, and register each file in order in [`scripts/migrate-db.ts`](scripts/migrate-db.ts) (run via `pnpm db:migrate`).
- Every run reapplies all migrations in one transaction with a 5-second lock timeout and a 20-second statement timeout, so keep each migration fast. Test both fresh and repeat applies by dropping the new table or column in [`tests/browser/postgres-setup.ts`](tests/browser/postgres-setup.ts) before the two migration passes.
- Migrations reach production before the new code does: make additive changes first and drop or rename columns only in a later release. Use `db:push` only for disposable development databases.

## Releasing Amber

- Git pushes do not auto-deploy Amber. Release whenever a change is ready; there is no release window.
- A release covers applying needed schema migrations, deploying, and verifying production:
  1. Start from a clean checkout of a verified commit that has already been pushed to GitHub so production always matches a pushed commit. It must include everything on `origin/main`; `pnpm release` stops if it does not.
  2. Run `pnpm release`. It takes a release lock so releases cannot overlap, runs `pnpm db:migrate:production` and deploys to `talyen-s-projects/amber`. Do not run the migration separately. Confirm any other Vercel command you run (`logs`, `env`, `inspect`) targets `talyen-s-projects/amber`.
  3. After deployment, run `pnpm smoke:prod -- --vercel`, confirm the `amberstocks.com` alias points at the new deployment, and check the runtime logs.
