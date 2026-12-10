#!/bin/sh
set -eu

if [ "${1:-serve}" = "serve" ]; then
    node dist/cli.js migrate
    node dist/cli.js ingest
    if [ -n "${SKA_BOOTSTRAP_KEYS:-}" ]; then
        node dist/cli.js keys bootstrap
    fi
    exec node dist/server.js
fi

exec "$@"
