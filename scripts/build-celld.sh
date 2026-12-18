#!/usr/bin/env bash
# Build celld v0.6.3 from source into ./bin/celld.
#
# Deno stopped celld on 2026-12-10 ("merging our celld efforts into workerd")
# and removed the source from the default branch. The last release, v0.6.3,
# is still in the repository history, so pin to that commit.
set -euo pipefail
CELLD_COMMIT=8702f6d186c77698dbfb30cf29e3b1922a88f008 # v0.6.3
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="${CELLD_SRC:-$ROOT/.cache/celld-src}"
mkdir -p "$ROOT/bin" "$(dirname "$SRC")"
if [ ! -d "$SRC/.git" ]; then
  git clone https://github.com/denoland/celld.git "$SRC"
fi
git -C "$SRC" fetch --quiet origin
git -C "$SRC" checkout --quiet "$CELLD_COMMIT"
# `lab` = release with thin LTO (~5 min on 4 cores); use `release` for fat LTO.
(cd "$SRC" && cargo build --locked --profile "${CELLD_PROFILE:-lab}" -p celld)
cp "$SRC/target/${CELLD_PROFILE:-lab}/celld" "$ROOT/bin/celld"
"$ROOT/bin/celld" --version
