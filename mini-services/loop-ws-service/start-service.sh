#!/bin/bash
# The script lives in the service directory — cd relative to itself so it
# works from any checkout path (previously hardcoded /home/z/my-project).
cd "$(dirname "$0")" || exit 1
# No --hot, deliberately (audit 2026-12-09), matching the sibling services
# (fleet-harvester/start-service.sh, loop-worker/index.ts): this relay runs a
# poller + socket server, so a mid-run hot re-eval instantiates a SECOND
# server + poller while the old sockets are abandoned — and the file is not
# on the loop's protected list, so the loop may legitimately rewrite it.
exec setsid nohup bun index.ts >> service.log 2>&1 < /dev/null
