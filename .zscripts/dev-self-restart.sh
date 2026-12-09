#!/bin/bash
# dev-self-restart.sh — the Next.js dev server's controlled self-recycle.
#
# WHY THIS EXISTS (supervisor consolidation, 2026-12-04)
# ──────────────────────────────────────────────────────────────────────
# The retired dev-watchdog (mini-services/dev-watchdog, :3005) recycled
# an over-ceiling next-server because a process cannot resurrect itself.
# That watchdog moved into the server process itself
# (src/lib/supervise/supervisor.ts) — but the self-recycle still needs
# SOMEONE that survives our own death: this one-shot detached helper.
#
# Sequence (driven by the supervisor's memguard, anon > 900MB post-warmup):
#   supervisor spawns this helper (detached) with its own pid
#     → supervisor calls process.exit()
#     → helper force-kills the old pid if the graceful exit stalls
#     → waits for :3000 to actually free (stuck-terminating servers
#       block the replacement — learned the hard way 2026-11-24 02:37)
#     → rotates dev.log → dev.log.1, clears a stale .next/dev/lock
#     → relaunches `bun run dev` detached (V8 heap capped 640MB,
#         RETUNE 3: forces hard GC; worst case the dashboard lags)
#     → the new server's instrumentation reboots the supervisor.
#
# It is a TRANSIENT (lives ~30s), not a resident agent: exactly one
# supervisor process exists at any time, and this script only exists
# inside the recycle window. Lives under .zscripts/ (protected prefix):
# the self-enhancement loop's scan scopes are src/lib/pipeline,
# src/app, src/components — it can never mutate its own recovery path.
#
# USAGE: dev-self-restart.sh <pid-to-recycle>
# Never use bun run build.

set -u

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
VICTIM_PID="${1:-}"
LOG="$PROJECT_DIR/.zscripts/dev-self-restart.log"

stamp() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" >> "$LOG"; }

stamp "helper started (victim pid: ${VICTIM_PID:-none})"

# 1. Kill the victim. The supervisor has usually already exited
#    gracefully; this guarantees the port frees even when the exit
#    stalls (Turbopack holding a compile lock, etc.).
if [ -n "$VICTIM_PID" ] && kill -0 "$VICTIM_PID" 2>/dev/null; then
    sleep 3
    if kill -0 "$VICTIM_PID" 2>/dev/null; then
        kill -TERM "$VICTIM_PID" 2>/dev/null || true
        sleep 5
        kill -KILL "$VICTIM_PID" 2>/dev/null || true
        stamp "victim $VICTIM_PID signalled (TERM then KILL if stuck)"
    else
        stamp "victim $VICTIM_PID already gone (graceful exit worked)"
    fi
fi

# 2. Wait for :3000 to actually free (max ~20s).
freed=0
for _ in $(seq 1 20); do
    if ! curl -s -o /dev/null --connect-timeout 1 --max-time 2 http://127.0.0.1:3000/ 2>/dev/null; then
        freed=1
        break
    fi
    sleep 1
done
stamp "port 3000 freed: $freed (1=yes, 0=timeout — relaunching anyway)"

# 3. Rotate dev.log (keep one generation of the pre-recycle log) and
#    clear a stale dev lock (a crashed instance blocks the new one).
[ -f "$PROJECT_DIR/dev.log" ] && mv "$PROJECT_DIR/dev.log" "$PROJECT_DIR/dev.log.1" 2>/dev/null || true
rm -f "$PROJECT_DIR/.next/dev/lock" 2>/dev/null || true

# 4. Relaunch detached, V8 heap-capped. Same shape as the boot path and
#    the cron keepalive's relaunch command (proven across 1500+ runs).
#    audit: NO outer redirect — `bun run dev` itself heals .env and pipes
#    `next dev` through `tee dev.log`; redirecting here too left two
#    writers holding dev.log open with interleaved duplicate writes. The
#    inner tee owns the log; only stdin stays detached.
cd "$PROJECT_DIR"
NODE_OPTIONS="--max-old-space-size=640" setsid bun run dev < /dev/null &
stamp "relaunched dev server (setsid pid $!)"

# 5. Verify best-effort; log the outcome. The slimmed cron keepalive is
#    the outer backstop if this somehow fails.
sleep 20
CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://localhost:3000/api/healthz 2>/dev/null || echo 000)
stamp "relaunch health: $CODE"
stamp "helper done"
