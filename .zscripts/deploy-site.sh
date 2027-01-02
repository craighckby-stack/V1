# Cloud redeploy recipe (helper-evolution-cdx3.zai-ai.site, siteId 2132410627268968448)
# Full sequence for future redeploys. Build happens in /tmp/loop-deploy
# (build sandbox) so the live dev server's .next is never touched.
#
#   1. rsync -a --delete --exclude node_modules --exclude .next --exclude .git \
#        --exclude 'db/' --exclude 'db-fresh/' --exclude '.zcode-site*' \
#        --exclude '.zscripts/' --exclude 'dev.log*' --exclude 'tool-results/' \
#        --exclude 'upload/' --exclude '.data/' --exclude '.env*' \
#        /home/z/my-project/ /tmp/loop-deploy/
#   2. cd /tmp/loop-deploy && bunx prisma db push --skip-generate \
#        with DATABASE_URL=file:/tmp/loop-deploy/db-fresh/custom.db   (schema seed)
#   3. bun run build   (standalone; next.config.ts trace-include fix must be present)
#   4. stage: rm -rf .zcode-site/stage; mkdir -p .zcode-site/stage/.next
#      cp -a .next/standalone/. stage/; cp -a .next/static stage/.next/static
#      cp -a public stage/public; cp -a db-fresh stage/db-fresh
#      cp .zscripts/site-start.sh stage/start.sh && chmod +x
#      cp -a mini-services stage/; rm -rf stage/db stage/.env stage/.data
#   5. node .zscripts/zcode-site.mjs check .zcode-site/stage   (expect live/200)
#   6. node .zscripts/zcode-site.mjs deploy .zcode-site/stage  (site already linked)
#
# NOTES:
# - cloud unpack DROPS top-level node_modules/@prisma/client (traced dep);
#   start.sh repairs it at boot from the .next/node_modules hashed copy.
# - cloud has NO git binary: git-dependent APIs (merge-back POST etc.) 500
#   there; read APIs and dashboard degrade gracefully.
# - never package stage/db (broken symlink) or stage/.env (secrets).
#
# HEARTBEAT SINK (2027-01-02, /live page): the deployed site now accepts the
# sandbox loop's status pushes (POST /api/public/loop-heartbeat, token-gated).
# At stage time (step 4), append to stage/start.sh BEFORE exec:
#   export LOOP_HEARTBEAT_TOKEN="<value of LOOP_HEARTBEAT_TOKEN in sandbox .env>"
# The token lives in sandbox .env and the stage copy only — never in git.
# Sandbox pusher: scripts/loop-heartbeat-push.ts (platform cron, 5-min).
