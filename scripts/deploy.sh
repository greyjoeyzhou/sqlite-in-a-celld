#!/usr/bin/env bash
# Deploy this Worker to a celld fleet bucket.
#   ADMIN_TOKEN=... CELLD_BUCKET=s3://cells [S3_ENDPOINT=http://127.0.0.1:9000 AWS_REGION=us-east-1] \
#   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... scripts/deploy.sh
# `celld deploy` takes string vars from the config only (it ignores .dev.vars),
# so ADMIN_TOKEN is injected into a throwaway, git-ignored copy of the config.
# Anyone with bucket access can read it; bucket access is fleet-admin anyway.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CELLD="${CELLD_BIN:-$( [ -x "$ROOT/bin/celld" ] && echo "$ROOT/bin/celld" || echo celld )}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN}"
: "${CELLD_BUCKET:?set CELLD_BUCKET, e.g. s3://cells}"
export PATH="$ROOT/node_modules/.bin:$PATH" # esbuild
CFG="$ROOT/.wrangler.deploy.json"
trap 'rm -f "$CFG"' EXIT
node -e '
const fs = require("fs");
const src = fs.readFileSync(process.argv[1], "utf8").replace(/^\s*\/\/.*$/gm, "");
const cfg = JSON.parse(src);
cfg.vars = { ...cfg.vars, ADMIN_TOKEN: process.env.ADMIN_TOKEN };
fs.writeFileSync(process.argv[2], JSON.stringify(cfg, null, 2));
' "$ROOT/wrangler.jsonc" "$CFG"
args=(deploy --config "$CFG" --bucket "$CELLD_BUCKET")
[ -n "${S3_ENDPOINT:-}" ] && args+=(--endpoint "$S3_ENDPOINT")
[ -n "${AWS_REGION:-}" ] && args+=(--region "$AWS_REGION")
"$CELLD" "${args[@]}"
