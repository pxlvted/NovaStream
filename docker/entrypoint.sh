#!/bin/sh
set -eu

if [ "${1:-}" = node ] && [ "${2:-}" = server.js ] && [ -z "${SESSION_SECRET:-}" ]; then
    secret_file=/data/.session-secret
    if [ ! -s "$secret_file" ]; then
        (
            umask 077
            temporary_file=$(mktemp /data/.session-secret.XXXXXX)
            trap 'rm -f "$temporary_file"' EXIT
            node -p 'require("node:crypto").randomBytes(32).toString("hex")' > "$temporary_file"
            # Create the final file atomically, even if another startup gets here first.
            ln "$temporary_file" "$secret_file" 2>/dev/null || [ -s "$secret_file" ]
        )
    fi
    SESSION_SECRET=$(cat "$secret_file")
    export SESSION_SECRET
fi

exec /usr/local/bin/docker-entrypoint.sh "$@"
