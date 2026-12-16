#!/bin/sh
# Entrypoint of the production image: runs the command (by default the
# server) as the unprivileged `node` user.
#
# Started as root (the default), it first gives node the data directory:
# volumes written by images that ran as root hold root-owned files. Only
# entries not already owned by node (user and group) are changed, so after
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
  if [ -n "$(find "$data_dir" \( ! -user node -o ! -group node \) -print -quit)" ]; then
    echo "entrypoint: giving the files in $data_dir to the node user" >&2
    find "$data_dir" \( ! -user node -o ! -group node \) -exec chown -h node:node {} +
  fi
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups -- "$@"
fi

exec "$@"
