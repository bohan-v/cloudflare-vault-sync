#!/usr/bin/env bash
set -euo pipefail

mkdir -p /qa/user-data /qa/vault /tmp/qa-runtime
chmod 0700 /tmp/qa-runtime
export XDG_RUNTIME_DIR=/tmp/qa-runtime

# Start headless X11 framebuffer directly so signals and logs stay attached to Obsidian.
Xvfb :99 -screen 0 1280x800x24 -ac -nolisten tcp >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

for _ in $(seq 1 50); do
  if [ -S /tmp/.X11-unix/X99 ]; then
    break
  fi
  sleep 0.05
done
export DISPLAY=:99

# Electron 34+ in Obsidian 1.15+ binds DevTools exclusively to 127.0.0.1 inside
# the container; forward container 0.0.0.0:9222 -> 127.0.0.1:9223 while host
# `docker run` publishes `-p 127.0.0.1:<hostPort>:9222` on loopback only.
socat TCP-LISTEN:9222,bind=0.0.0.0,fork,reuseaddr TCP:127.0.0.1:9223 2>/tmp/socat.log &
SOCAT_PID=$!

cleanup() {
  kill -TERM "$SOCAT_PID" "$XVFB_PID" 2>/dev/null || true
}
trap cleanup EXIT

/opt/obsidian/obsidian \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --no-first-run \
  --no-default-browser-check \
  --disable-background-timer-throttling \
  --disable-renderer-backgrounding \
  --disable-backgrounding-occluded-windows \
  --user-data-dir=/qa/user-data \
  --remote-debugging-port=9223 \
  --remote-debugging-address=127.0.0.1 \
  "$@"
