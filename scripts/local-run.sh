#!/bin/bash
# Runs FreeSender + the outreach router on this Mac (http://localhost:8795) and fires the
# every-minute cron that wrangler dev does not run by itself. launchd restarts it if it stops.
set -u
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
cd "$(dirname "$0")/.."
pnpm build >/dev/null 2>&1 || echo "build failed, serving last build"
pnpm exec wrangler d1 migrations apply DB --local >/dev/null 2>&1 || true
pnpm exec wrangler dev --port 8795 --ip 127.0.0.1 --test-scheduled &
DEV=$!
trap 'kill $DEV 2>/dev/null' EXIT TERM INT
until curl -sf -o /dev/null http://127.0.0.1:8795/api/health; do kill -0 $DEV 2>/dev/null || exit 1; sleep 2; done
TICK=0
while kill -0 $DEV 2>/dev/null; do
  curl -sf -o /dev/null "http://127.0.0.1:8795/__scheduled?cron=*+*+*+*+*" || echo "$(date) cron tick failed"
  # Every 15 minutes: read-only sync of the LinkedIn construction campaign (never writes to it).
  if [ $((TICK % 15)) -eq 0 ] && [ -f "$HOME/.aside/u/0/outreach/linkedin-construction/state.json" ]; then
    node scripts/import-linkedin-campaign.mjs || echo "$(date) campaign sync failed"
  fi
  TICK=$((TICK + 1))
  sleep 60
done
