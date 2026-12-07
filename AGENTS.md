# Working on Amber

Amber is a Next.js app on Vercel (Neon Postgres, Drizzle) for fundamental stock analysis built from SEC filings. The [README](README.md) covers local setup and the CI check suite; [docs/](docs/) holds the valuation method ([standard valuation](docs/STANDARD_VALUATION_PLAN.md), [methods](docs/OPERATING_VALUATION.md)) and research records.

- Run the scripts, git commands (including `git commit` and `git push`), and checks needed to complete an authorized task yourself. Never leave routine commands for the user to remember or run manually. Use the repository's existing commands and connected credentials, and hand work back only when progress requires access they must grant, a decision outside the agreed scope, or approval for a destructive operation.
- Own the git workflow end to end without asking: choose whether to work on `main` or a short-lived branch, commit, push, open and merge pull requests when one helps, and clean up branches afterwards. Do not ask the user to decide on pushes, branches or PRs; report what you did.
- Put production schema changes in reviewed, versioned SQL with an idempotent apply and a verification step, and add them to `pnpm db:migrate`. Use `db:push` only for disposable development databases.
- A request to release Amber includes applying the reviewed schema changes the release needs, checking the result, and verifying production after deployment. Confirm the linked Vercel project is `talyen-s-projects/amber`.
- Git pushes do not auto-deploy Amber. Run `pnpm lint`, `pnpm typecheck`, and `pnpm test`, then `pnpm release` from a clean checkout of the commit to ship. It runs `pnpm db:migrate:production` against the production environment and deploys, so do not run the migration separately. It takes a release lock and waits for the hourly release window; pass `--urgent` only when the user asks for an immediate release.
- After deployment, run `pnpm smoke:prod -- --vercel` and check the production alias and runtime logs.
