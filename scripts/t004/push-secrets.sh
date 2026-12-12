#!/usr/bin/env bash
# Stores the GitHub App credentials from .secrets/github-app.json as Amplify Gen 3
# secrets for one environment (default: preview). Values go through stdin only.
#
#   bash scripts/t004/push-secrets.sh [env]
# Then redeploy that environment: aws amplifygen3 deploy -e <env>
set -euo pipefail
ENV="${1:-preview}"
if [ "$ENV" = "production" ]; then
  echo "Refusing production: get Chintan's explicit yes and run the var set commands by hand." >&2
  exit 2
fi
F=".secrets/github-app.json"
[ -f "$F" ] || { echo "Missing $F: run scripts/t004/register-app.mjs first." >&2; exit 2; }

field() { node -e 'const f=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(f[process.argv[2]]))' "$F" "$1"; }

field id             | aws amplifygen3 var set GITHUB_APP_ID --secret -e "$ENV"
field pem            | aws amplifygen3 var set GITHUB_APP_PRIVATE_KEY --secret -e "$ENV"
field webhook_secret | aws amplifygen3 var set GITHUB_WEBHOOK_SECRET --secret -e "$ENV"
# GitHub Actions (app id 15368) running the demo repo's "verify" job is the only trusted CI producer.
aws amplifygen3 var set LIMPID_TRUSTED_CHECKS "15368:verify" -e "$ENV"

echo "Set 4 variables on '$ENV'. Redeploy to apply: aws amplifygen3 deploy -e $ENV"
