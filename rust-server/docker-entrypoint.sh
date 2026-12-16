#!/bin/sh
# Entrypoint of the production image: runs the command (by default the
# server) as the unprivileged app user (uid/gid 1000).
#
# Started as root (the default), it first gives uid/gid 1000 the data directory:
# volumes written by images that ran as root hold root-owned files. Only
# entries not already owned by 1000:1000 are changed, so after
# the first start this finds nothing to do. find does not follow symlinks,
# and chown -h changes a link itself, never its target. Then it drops root for good
# (setpriv, from util-linux) and execs the command, which becomes PID 1.
#
# Started as another user (docker run --user ...), it changes nothing and
# execs the command as that user.
set -eu

data_dir=/app/apps/server/data

if [ "$(id -u)" = 0 ]; then
  mkdir -p "$data_dir"
  if [ -n "$(find "$data_dir" \( ! -uid 1000 -o ! -gid 1000 \) -print -quit)" ]; then
    echo "entrypoint: giving the files in $data_dir to uid 1000" >&2
    find "$data_dir" \( ! -uid 1000 -o ! -gid 1000 \) -exec chown -h 1000:1000 {} +
  fi
  export HOME=/home/app
  exec setpriv --reuid=1000 --regid=1000 --clear-groups -- "$@"
fi

exec "$@"
