#!/bin/bash
# LOOP on ZCode Sites — standalone Next.js server + fresh schema DB.
# Sidecar mini-services (loop-worker/loop-ws/fleet-harvester) require the
# bun runtime which the cloud does not preinstall; they degrade to logged
# respawn-failures under the supervisor's 16/h cap. The dashboard, all
# read APIs, and the TARGET pipeline (with an operator-pasted token) work.
set -e
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$APP_DIR"

# Writable runtime state: cloud sets DATA_DIR=/data; local check falls
# back to a stage-local dir.
DATA_DIR="${DATA_DIR:-$APP_DIR/.data}"
mkdir -p "$DATA_DIR/loop/db" "$APP_DIR/db"

# Seed the schema-only DB on first boot; after that /data's copy is the
# live one (survives server restarts within the instance lifetime).
cp -n "$APP_DIR/db-fresh/custom.db" "$DATA_DIR/loop/db/custom.db" || true
ln -sfn "$DATA_DIR/loop/db/custom.db" "$APP_DIR/db/custom.db"

# PRISMA PACK REPAIR (2026-12-14): the cloud pack/unpack drops the
# top-level node_modules/@prisma/client package (it was traced as a
# dependency and packed under .next/node_modules/<name>-<hash>/ instead),
# but node_modules/.prisma/client survives and REQUIRES
# @prisma/client/runtime/library.js — without repair every prisma-backed
# API 500s. Restore the package from the traced copy (byte-identical).
HASHED_CLIENT="$(ls -d "$APP_DIR"/.next/node_modules/@prisma/client-* 2>/dev/null | head -1 || true)"
if [ -n "$HASHED_CLIENT" ] && [ ! -f "$APP_DIR/node_modules/@prisma/client/runtime/library.js" ] && [ -f "$HASHED_CLIENT/runtime/library.js" ]; then
  mkdir -p "$APP_DIR/node_modules/@prisma/client"
  cp -a "$HASHED_CLIENT/." "$APP_DIR/node_modules/@prisma/client/"
  echo "[start.sh] prisma pack repair: restored @prisma/client from $HASHED_CLIENT"
fi

# Mutation-gate key: the terminal auto-provisions it same-origin from
# /api/self-enhance/session-key, so mutations work with zero operator
# input. Generated per boot; the fail-closed gate needs SOME key set.
export LOOP_API_KEY="${LOOP_API_KEY:-$(head -c 24 /dev/urandom | base64 | tr -d '=+/' | tr -d '\n')}"
export DATABASE_URL="file:$APP_DIR/db/custom.db"
export NODE_ENV=production
export PORT="${PORT:-3000}"
export NEXT_TELEMETRY_DISABLED=1

exec node "$APP_DIR/server.js"
