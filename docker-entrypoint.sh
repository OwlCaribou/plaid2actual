#!/bin/sh
# With arguments, run that one command, e.g. `setup`, `import --since=2025-01-01`, `ls`.
# Without arguments, run `import` every SYNC_INTERVAL minutes.
set -u

if [ "$#" -gt 0 ]; then
    exec node /app/index.js "$@"
fi

interval=${SYNC_INTERVAL:-360}
if ! [ "$interval" -gt 0 ] 2>/dev/null; then
    echo "SYNC_INTERVAL must be a positive whole number of minutes, got '$interval'" >&2
    exit 2
fi

while true; do
    node /app/index.js import
    # Exit code 2 means a configuration problem (missing variables, setup not done yet, ...)
    # that retrying won't fix, so stop the container instead of looping.
    [ $? -ne 2 ] || exit 2
    sleep $((interval * 60))
done
