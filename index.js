#!/usr/bin/env node
import meow from "meow";
import run from "./cli.js";
import { ConfigError } from "./config.js";

const cli = meow(
    `
  Usage
    $ actualplaid <command> <flags>

  Commands & Options
    setup            Link bank accounts via Plaid and map them to Actual Budget accounts
    ls               List currently syncing accounts
    import           Sync new, changed and removed transactions into Actual Budget
      --account, -a  Only import this Actual account (and others sharing its bank login), ex: --account="My Checking"
      --since, -s    Skip new transactions dated before this day, format: yyyy-MM-dd, ex: --since=2025-01-01
    check            Compare Actual Budget balances to the balances Plaid reports
    relink           Log in to a bank again when Plaid says it's needed (reuses the existing connection)
    unlink           Remove a bank login from Plaid and stop syncing it
    config           Print the location of the actualplaid config file
    --version        Print the version of actualplaid being used

  Options for all commands
    --user, -u       Specify the user to load configs for

  Examples
    $ actualplaid import --account="My Checking" --since="2025-01-01"
`,
    {
        importMeta: import.meta,
        flags: {
            user: { shortFlag: "u", type: "string" },
            account: { shortFlag: "a", type: "string" },
            since: { shortFlag: "s", type: "string" },
        },
    }
);

try {
    await run(cli.input[0], cli.flags);
} catch (e) {
    // Exit quietly on Ctrl+C during a prompt.
    if (e?.name === "ExitPromptError") {
        process.exitCode = 130;
    } else {
        console.error(`Error: ${e.message}`);
        // 2 = configuration problem that retrying won't fix; the Docker loop stops on it.
        process.exitCode = e instanceof ConfigError ? 2 : 1;
    }
}
// Actual's API and the HTTP client can keep handles open; don't hang after the command finishes.
process.exit();
