#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
REPO="${1:-$(pwd)}"
PORT="${PORT:-3456}"

node "$DIR/server.js" "$REPO" --port="$PORT" --open
