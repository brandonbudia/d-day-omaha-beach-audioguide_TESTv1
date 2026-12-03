#!/bin/sh
set -eu

volume=/var/data/dday-editorial
if [ -L "$volume" ] || ! mountpoint -q "$volume"; then
  printf '%s\n' 'Démarrage refusé. Attachez le disque dédié à /var/data/dday-editorial.' >&2
  exit 1
fi

chown node:node "$volume"
chmod 0700 "$volume"
umask 077
# Exclusive across restarts. The kernel releases this lock if the process dies.
exec gosu node flock --exclusive --nonblock --no-fork "$volume/.service.lock" \
  node --import tsx /app/tools/editorial/hosted.ts
