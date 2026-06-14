#!/usr/bin/env bash
# TUItor install (pre-release). Clone this repo, then from its root run:  ./install.sh
#
# Installs from source with Bun and links the `tuitor` command onto your PATH. A single
# self-contained binary is not offered yet: opentui's native rendering library is loaded over
# FFI and does not survive `bun build --compile` (see docs/adr/0026-packaging-bun-compile-deferred).
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v bun >/dev/null 2>&1; then
  echo "TUItor needs Bun (https://bun.sh). Install it, then re-run ./install.sh" >&2
  exit 1
fi

echo "Installing dependencies…"
bun install

echo "Linking the 'tuitor' command…"
bun link

echo
if command -v tuitor >/dev/null 2>&1; then
  echo "✓ Installed $(tuitor --version)."
else
  echo "✓ Installed. Note: ~/.bun/bin is not on your PATH — add it, or run tuitor with:"
  echo "    bun $(pwd)/packages/cli/src/index.ts"
fi
echo
echo "Next:"
echo "    tuitor login            # sign in to Codex (ChatGPT) for the tutor"
echo "    tuitor doctor           # check your terminal + tutor setup"
echo "    tuitor learn \"<topic>\"   # start learning"
