#!/usr/bin/env bash
set -euo pipefail

export HOME="${HOME:-/home/guest}"
export USER="${USER:-guest}"
export PATH="/usr/local/bin:/opt/node/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"

mkdir -p /workspace "${HOME}/.cloudcli"

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

exec /opt/node/bin/node /opt/cloudagent/dist-server/server/index.js
