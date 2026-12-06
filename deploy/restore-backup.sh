#!/bin/sh
# Puts one backup folder back into the app's data volume and starts the app.
# Run where deploy/.env applies:  deploy/restore-backup.sh /path/to/backup-folder
# The data it replaces is kept in pre-restore-<time>/ inside the volume.
set -eu

[ $# -eq 1 ] || { echo "Usage: $0 <backup folder>" >&2; exit 2; }
[ -f "$1/manifest.json" ] || { echo "$1 has no manifest.json; give one backup folder, not the backups directory." >&2; exit 2; }
backup=$(cd "$1" && pwd)
cd "$(dirname "$0")"

docker compose stop app
docker compose run --rm --no-deps --user root -v "$backup:/restore:ro" --entrypoint sh app -c '
  set -eu
  node /app/restore-check.mjs /restore
  cd /app/.data
  aside="pre-restore-$(date -u +%Y%m%dT%H%M%SZ)"
  mkdir "$aside"
  # The old -wal and -shm files must go too, or SQLite would replay them onto the backup.
  for item in world.sqlite world.sqlite-wal world.sqlite-shm master.key owner-setup.code uploads; do
    if [ -e "$item" ]; then mv "$item" "$aside/"; fi
  done
  cp /restore/world.sqlite /restore/master.key .
  if [ -e /restore/owner-setup.code ]; then cp /restore/owner-setup.code .; fi
  if [ -d /restore/uploads ]; then cp -R /restore/uploads .; fi
  chown -R node:node /app/.data
  chmod 700 /app/.data "$aside"
  chmod 600 world.sqlite master.key
  if [ -e owner-setup.code ]; then chmod 600 owner-setup.code; fi
  if [ -d uploads ]; then chmod 700 uploads; chmod 600 uploads/*; fi
  echo "Restored. Replaced data kept in $aside"
'
docker compose up -d --wait app
