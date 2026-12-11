#!/usr/bin/env sh
set -e

# Everything that must survive an image update lives in /app/data (one
# volume): settings (.env), the database, API keys and the "setup done" flag.
# The app expects .env, botdata.db and .setup-complete in /app, so those
# paths become links into /app/data.
DATA=/app/data
mkdir -p "$DATA" /app/audio /app/logs /app/models

if [ ! -f "$DATA/.env" ]; then
  if [ -f /app/.env ] && [ ! -L /app/.env ]; then
    echo "[entrypoint] Moving the existing .env into $DATA"
    cp /app/.env "$DATA/.env"
  else
    echo "[entrypoint] First start: creating settings from .env.example (open http://<this-host>:8080 to set up)"
    cp /app/.env.example "$DATA/.env"
  fi
fi

for f in .env botdata.db .setup-complete; do
  if [ ! -L "/app/$f" ]; then
    if [ -f "/app/$f" ] && [ ! -e "$DATA/$f" ]; then
      cp "/app/$f" "$DATA/$f"
    fi
    if rm -f "/app/$f" 2>/dev/null; then
      ln -s "$DATA/$f" "/app/$f"
    else
      echo "[entrypoint] /app/$f is mounted from the host; using it as-is"
    fi
  fi
done

# Like start.sh: the setup wizard (and Settings) exit with code 75 to restart
# into the full app, so loop on that instead of stopping the container.
if [ "$1" = "node" ] && [ "$2" = "start.js" ]; then
  export SCANNER_LAUNCHER=1
  while :; do
    code=0
    node start.js || code=$?
    [ "$code" = "75" ] || exit "$code"
    echo "[entrypoint] Restarting Scanner Map to apply settings..."
  done
fi

exec "$@"
