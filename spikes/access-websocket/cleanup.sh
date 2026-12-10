#!/usr/bin/env bash
# PROTOTYPE, throwaway. Removes what wizard.sh created: the Worker, the Access app, and the service token.
set -euo pipefail
cd "$(dirname "$0")"
[[ -f .env ]] || { echo "No .env here: nothing to clean up."; exit 0; }
get() { grep -E "^$1=" .env | tail -n1 | sed -E "s/^$1='?(.*)'?$/\1/; s/'$//"; }
ACCOUNT=$(get CF_ACCOUNT_ID); APP=$(get ACCESS_APP_ID || true); TOKEN_ID=$(get CF_ACCESS_SERVICE_TOKEN_ID || true)
echo "Removes: Worker otto-spike-access, Access app ${APP:-none}, service token ${TOKEN_ID:-none} (account $ACCOUNT)."
read -r -p "Go ahead? [y/N] " reply; [[ "$reply" =~ ^[Yy] ]] || exit 0
read -r -s -p "API token (Account · Zero Trust · Edit), not saved: " CF_API_TOKEN; echo
CF_API_TOKEN="${CF_API_TOKEN#Bearer }"
[[ -n "$CF_API_TOKEN" && ! "$CF_API_TOKEN" =~ [[:space:]] ]] || { echo "That isn't a bare token (empty or has spaces). Run again and paste only the token."; exit 1; }
api() { curl -sS -X DELETE "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/access/$1" -H "Authorization: Bearer $CF_API_TOKEN" | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{const j=JSON.parse(s);console.log(j.success?"  deleted":"  failed: "+JSON.stringify(j.errors))})'; }
# The Worker first, so the hostname stops serving before Access goes.
npx wrangler delete --force || echo "  (wrangler delete failed or the Worker is already gone)"
[[ -n "$APP" ]] && { echo "Access app $APP:"; api "apps/$APP"; }
[[ -n "$TOKEN_ID" ]] && { echo "Service token $TOKEN_ID:"; api "service_tokens/$TOKEN_ID"; }
mv .env ".env.removed-$(date +%s)"
echo "Done. The old values are in .env.removed-*. Delete the otto-spike-access API token in the dashboard too."
