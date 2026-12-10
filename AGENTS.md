# AGENTS.md

Guidance for AI coding agents working in this repository.

## Project overview

plaid2actual imports bank transactions from Plaid into Actual Budget. It targets Plaid's Trial plan (10 production Items), but works with any plan.

- `index.js`: entry point and CLI flag parsing (meow)
- `cli.js`: commands (`setup`, `import`, `check`, `relink`, `unlink`, `ls`, `config`) and the Plaid Link web server
- `plaid.js`: Plaid client and the `/transactions/sync` loop
- `actual.js`: Actual Budget API access and Plaid → Actual transaction mapping/reconciliation
- `config.js`: environment parsing (`parseAppConfig`) and the persisted per-user store (`getConf`)
- `public/index.html`: Plaid Link page
- `test/`: `node:test` suite
- `Dockerfile` / `docker-entrypoint.sh` / `docker-compose.yml`: container image and example deployment

## Checklist for every change

### Tests

- Run the suite before and after changes: `npm ci && npm test`
- Add or update tests in `test/` for any behavior change or bug fix.
- Prefer table-driven loops over near-identical tests when cases differ only in inputs and expected output (see `test/config.test.js`).
- `test/actual.test.js` runs against a real, throwaway local Actual budget. Use it for anything that touches reconciliation instead of mocking the Actual API.
- Tests must never hit the network or the user's real config: inject a fake Plaid client (see `test/plaid.test.js`), and run the CLI with an isolated `HOME`/cwd (see `test/cli.test.js`).

### Plaid usage

- Every new access token permanently counts against the Trial plan's Item limit, and `/item/remove` does not give it back. Never add flows that create Items when an existing one could be reused. Re-authentication goes through Link update mode (`relink`).
- Usage is tracked in each store's `itemsCreated` list (counted across all users' production stores, see `createdItemIds`) and compared to `PLAID_ITEM_LIMIT` (`-1` = unlimited). Never remove ids from `itemsCreated`, including on unlink.
- `unlink` must keep its confirmation that unlinking doesn't free up a connection.
- Don't call per-request billed endpoints (`/accounts/balance/get`, `/transactions/refresh`) implicitly.
- Never log access tokens, secrets or full Plaid error objects (their request config includes the secret). Use `describeError`.

### README

Update `README.md` when a change affects users, in particular:

- New, renamed, or removed commands, flags or environment variables → update the **Parameters** table.
- Changes to installation or run instructions → update **Installation**.
- New known caveats → update **Limitations**.

### Docker

Keep these in sync with any parameter changes:

- `docker-compose.yml` (documents required and optional env vars)
- The **Parameters** table in `README.md` (the only other place variables are documented)
- `docker-entrypoint.sh`: with no arguments, it runs `import` every `SYNC_INTERVAL` minutes, and stops on exit code 2.
- Configuration problems that retrying can't fix must throw `ConfigError` (exit code 2), so the Docker loop stops instead of retrying.
- New files needed at runtime must be added to the `Dockerfile` `COPY` and the `.dockerignore` allowlist.

plaid2actual only supports running in Docker. `PLAID2ACTUAL_CONFIG_DIR` is set to `/config` by the `Dockerfile`, and the app refuses to start without it. It is internal, not a user parameter: don't add it to the README or `docker-compose.yml`. Tests set it to a temp dir. Don't add ways to run the script outside the container (env files, browser auto-open, configurable ports).

There is no migration path from the original actualplaid (old config files, `development` environment, old variable names). Don't add compatibility code for it.

## CI / release

- `.github/workflows/tests.yml`: runs `npm test` on pushes and PRs that change critical files. Can also be run manually.
- `.github/workflows/build.yml`: run manually, with a `branch` input (default `master`). Runs the tests on that branch, then builds and pushes it as `owlcaribou/plaid2actual:dev` (amd64 + arm64).
- `.github/workflows/promote-latest.yml`: promotes `dev` to `latest` and cuts a GitHub release, with notes built by `.github/scripts/release-notes.sh`.

Release notes list one line per commit on `master` (or the PR title for merged PRs), so:

- Write commit subjects and PR titles as user-facing changes, e.g. "Add relink command to re-authenticate a bank".
- Add `[skip changelog]` to the commit message or PR title for internal-only changes (tests, CI, docs for agents).
