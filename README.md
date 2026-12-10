[![Node Tests](https://github.com/OwlCaribou/plaid2actual/actions/workflows/tests.yml/badge.svg)](https://github.com/OwlCaribou/plaid2actual/actions/workflows/tests.yml)
![Docker Pulls](https://img.shields.io/docker/pulls/owlcaribou/plaid2actual)

# plaid2actual

plaid2actual imports transactions from your bank accounts into [Actual Budget](https://actualbudget.org) using the [Plaid](https://plaid.com) API.

It is a revival of [youngcw/actualplaid](https://github.com/youngcw/actualplaid). That project was deprecated in 2024, when Plaid shut down its free "development" environment. Plaid now offers a free [Trial plan](https://plaid.com/docs/account/billing/) with real production data for up to 10 bank connections, which is plenty for personal use. plaid2actual is built for that plan, and works with paid plans too.

## How It Works

1. **Link**: `setup` serves a small web page with Plaid Link, where you log in to each of your banks. You then map each bank account to an account in Actual.
2. **Import**: `import` asks Plaid's [`/transactions/sync`](https://plaid.com/docs/api/products/transactions/#transactionssync) for everything that changed since the last run and applies it to Actual:
   - **New transactions** are imported, de-duplicated by Plaid's transaction ID, and run through your Actual rules.
   - **Pending transactions** are imported as uncleared. When one posts, the existing Actual transaction is updated in place (new amount and date, marked cleared), so the category and notes you set are kept.
   - **Modified** transactions are updated, and **removed** ones (e.g. a pending charge that dropped off) are deleted.
   - The first import of a newly linked bank pulls all the history Plaid has (up to `PLAID_DAYS_REQUESTED`, default 2 years).
   - Sync progress is only saved after Actual has synced, so a failed run is simply retried next time.

With Docker, the container runs `import` every `SYNC_INTERVAL` minutes.

## Prerequisites

- An Actual Budget server
- A [Plaid account](https://dashboard.plaid.com/signup) with API keys (Trial plan or higher for real banks)
- Either of the following:
    - Docker (including Docker Compose)
    - Node.js 22+ and git

## Installation

1. Get your Plaid **client ID** and **secret** from [Developers → Keys](https://dashboard.plaid.com/developers/keys). Each environment has its own secret: use the Production secret for real banks, or the Sandbox secret to try things out with Plaid's test banks (username `user_good`, password `pass_good`).
2. In Actual, create the accounts you want to sync, and copy your budget's **Sync ID** from Settings → Advanced settings.
3. Pick one of the following installation methods.

### Option 1: Docker Compose (recommended)

1. Download the [docker-compose.yml](https://github.com/OwlCaribou/plaid2actual/blob/master/docker-compose.yml) file and fill in the required variables.
2. Link your banks and map them to Actual accounts. This is interactive and serves the Plaid Link page on http://localhost:3000:

   ```
   docker compose run --rm --service-ports plaid2actual setup
   ```

3. Start the importer:

   ```
   docker compose up -d
   ```

Run any other command the same way, e.g. `docker compose run --rm plaid2actual ls` or `docker compose run --rm plaid2actual import --since=2025-01-01`. `relink` needs `--service-ports`, like `setup`.

`/config` holds your linked banks (including Plaid access tokens), account mappings and sync progress. Keep it mounted so it survives container updates, and keep it private.

### Option 2: Docker

```
docker run -it --rm -p 127.0.0.1:3000:3000 -v plaid2actual-config:/config \
  -e PLAID_CLIENT_ID=... -e PLAID_SECRET=... -e PLAID_ENV=production \
  -e ACTUAL_SERVER_URL=http://actual.example:5006 -e ACTUAL_SERVER_PASSWORD=... -e ACTUAL_BUDGET_SYNC_ID=... \
  docker.io/owlcaribou/plaid2actual:latest setup

docker run -d --restart unless-stopped -v plaid2actual-config:/config \
  -e PLAID_CLIENT_ID=... -e PLAID_SECRET=... -e PLAID_ENV=production \
  -e ACTUAL_SERVER_URL=http://actual.example:5006 -e ACTUAL_SERVER_PASSWORD=... -e ACTUAL_BUDGET_SYNC_ID=... \
  docker.io/owlcaribou/plaid2actual:latest
```

### Option 3: Node.js and cron

1. Clone this repo (`git clone https://github.com/OwlCaribou/plaid2actual`) and run `npm ci`.
2. Copy `.env.sample` to `.env` and fill it in.
3. Run `node index.js setup`.
4. Run `node index.js import` whenever you want to sync, e.g. every 6 hours from crontab:
    - `0 */6 * * * cd /path/to/plaid2actual && /usr/bin/env node index.js import`

## Commands

| Command  | Description                                                                                                                                                                                                                                       |
|----------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `setup`  | Link banks with Plaid Link, then map their accounts to Actual accounts. Interactive.                                                                                                                                                               |
| `import` | Import new, changed and removed transactions. `--since=yyyy-MM-dd` skips new transactions before that date. `--account="Name"` imports only that Actual account, plus any others that share its bank login.                                         |
| `check`  | Compare Actual balances to the balances Plaid reports.                                                                                                                                                                                            |
| `relink` | Log in to a bank again when it asks for it (Plaid's `ITEM_LOGIN_REQUIRED`). Uses Plaid Link [update mode](https://plaid.com/docs/link/update-mode/), which repairs the existing connection instead of creating a new one. Interactive.               |
| `unlink` | Remove a bank login from Plaid (`/item/remove`) and stop syncing it. On paid plans this ends the Transactions subscription for that bank. It does **not** free up a connection, so it asks you to confirm first. Only unlink banks you'll never use again. Interactive. |
| `ls`     | List linked banks, account mappings and (in production) connections used.                                                                                                                                                                       |
| `config` | Print the location of the config file.                                                                                                                                                                                                            |

All commands accept `--user=<name>` (`-u`) to keep separate configs, e.g. for different budgets.

## Parameters

| Environment Variable                | Required | Description                                                                                                                                       | Default            |
|-------------------------------------|----------|---------------------------------------------------------------------------------------------------------------------------------------------------|--------------------|
| `PLAID_CLIENT_ID`                   | Yes      | Your Plaid client ID.                                                                                                                             | None               |
| `PLAID_SECRET`                      | Yes      | Your Plaid secret for `PLAID_ENV`.                                                                                                                | None               |
| `ACTUAL_SERVER_URL`                 | Yes      | URL of your Actual server, as reachable from plaid2actual.                                                                                        | None               |
| `ACTUAL_SERVER_PASSWORD`            | Yes      | Your Actual server password.                                                                                                                      | None               |
| `ACTUAL_BUDGET_SYNC_ID`             | Docker   | The budget's Sync ID (Actual → Settings → Advanced settings). When running directly, you're asked for it once if unset.                           | None               |
| `PLAID_ENV`                         | No       | `production` for real banks (including the Trial plan) or `sandbox` for Plaid's test banks.                                                        | `sandbox`          |
| `ACTUAL_SERVER_ENCRYPTION_PASSWORD` | No       | Only if your budget file uses end-to-end encryption.                                                                                              | None               |
| `SYNC_INTERVAL`                     | No       | Docker only: minutes between imports. Plaid checks banks for new transactions 1–4 times a day.                                                     | `360`              |
| `PLAID_ITEM_LIMIT`                  | No       | Production bank connections (Items) your Plaid plan allows, or `-1` for unlimited. Used to show usage and warn before you run out.                 | `10`               |
| `PLAID_COUNTRY_CODES`               | No       | Comma-separated country codes of your banks.                                                                                                      | `US`               |
| `PLAID_LANGUAGE`                    | No       | Language of the Plaid Link page.                                                                                                                  | `en`               |
| `PLAID_DAYS_REQUESTED`              | No       | Days of history to request when a bank is first linked (1–730). Only applies to banks linked after it's set.                                      | `730`              |
| `APP_PORT`                          | No       | Port of the Plaid Link page used by `setup` and `relink`.                                                                                         | `3000`             |
| `APP_BIND_ADDRESS`                  | No       | Address the Plaid Link page listens on. Set to `0.0.0.0` in the Docker image.                                                                     | `127.0.0.1`        |
| `APP_URL`                           | No       | URL you open the Plaid Link page at, if it's not `http://localhost` (e.g. behind an HTTPS reverse proxy).                                          | `http://localhost` |
| `PLAID_REDIRECT_URI`                | No       | OAuth redirect URI. Only needed for OAuth banks linked from a mobile browser; also add it under [Allowed redirect URIs](https://dashboard.plaid.com/developers/api). | None |
| `DEBUG`                             | No       | Set to `1` to show the Actual API's internal logging.                                                                                             | None               |

`PLAID_SECRET_PRODUCTION` and `PLAID_SECRET_SANDBOX` from the original actualplaid still work in place of `PLAID_SECRET`.

## Plaid plans and connections

- Each bank login (a Plaid *Item*) uses one connection, however many accounts it has. On the Trial plan you can create 10, and **every Item ever created counts**: Plaid's docs say removing an Item with `/item/remove` does not let you create more.
- plaid2actual keeps count of every production connection it has created, including unlinked ones, across all `--user` configs. `setup` and `ls` show it against `PLAID_ITEM_LIMIT` (default 10, the Trial limit; `-1` for unlimited). They warn when 2 or fewer are left, and again when none are. Connections created outside plaid2actual (e.g. with another app on the same Plaid account) aren't included; the [Plaid Dashboard](https://dashboard.plaid.com/) has the authoritative number.
- So log in to each bank only once. Linking accounts that are already linked is blocked, so you don't use a connection by accident.
- When a bank asks you to log in again, use `relink`, not `unlink` + `setup`. Relinking keeps the same Item.
- `check` uses the balances from `/accounts/get`, which is free, rather than the per-request `/accounts/balance/get`, so they can lag by a few hours.

## OAuth banks

Many large US banks (Chase, US Bank, etc.) only connect via OAuth, which needs some setup in the Plaid Dashboard:

- Fill out your [Company Profile](https://dashboard.plaid.com/settings/company/profile) (as an individual is fine) and [App Branding](https://dashboard.plaid.com/settings/company/app-branding).
- Complete the security questionnaire if asked. Answering truthfully that this is for personal use, with you as the only person with access, has worked for others.
- Check the [OAuth institutions](https://dashboard.plaid.com/settings/compliance/us-oauth-institutions) page; some banks enable access immediately, others take a while.

Linking OAuth banks from a desktop browser on `http://localhost` works without a redirect URI. If you serve the link page from another machine, put it behind HTTPS (e.g. a reverse proxy to port 3000), ideally with authentication in front of it, and set `APP_URL` to that address.

## Limitations

- The first import doesn't create a starting balance; add one manually in Actual. `check` helps you find the right number.
- Right after linking, Plaid may still be fetching history. If `import` says so, wait a few minutes and run it again.
- Investment accounts aren't supported (`/transactions/sync` doesn't cover them).
- With `restart: unless-stopped`, Docker restarts the container (with back-off) even after it stops on a configuration error, so check `docker compose logs` if nothing is being imported.

## Upgrading from actualplaid

Existing configs keep working when running directly: linked banks and account mappings are read from the same config file. To move them into Docker, copy the file shown by `node index.js config` into your `/config` volume. The first `import` after upgrading starts a fresh sync for each bank. Transactions that were already imported are matched by their Plaid ID and not duplicated. Use `--since` to limit how far back that first run looks.

If you used `PLAID_ENV=development`, switch to `production` and link your banks again. Development Items no longer exist.
