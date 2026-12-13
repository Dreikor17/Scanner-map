#!/usr/bin/env bash
# Scanner Map self-update: pull latest code, install deps, run DB migrations.
# Invoked by Settings -> Updates, or run manually:  bash scripts/update.sh
set -e
cd "$(dirname "$0")/.."

echo "==> Scanner Map update starting"
echo "==> Current version: $(node -e "console.log(require('./package.json').version)" 2>/dev/null || echo unknown)"

if [ ! -d .git ]; then
  echo "!! Not a git checkout. Re-download the latest release to update."
  exit 1
fi

# Local changes (an edited public/config.js, an added talkgroups.csv...) are
# set aside for the pull and put back afterwards, also if the pull fails.
# Before, they were left in the stash without a word.
stashed=0
put_back_local_changes() {
  [ "$stashed" = 1 ] || return 0
  stashed=0
  echo "==> Putting your local changes back"
  if ! git stash pop; then
    echo "!! Your local changes clash with the update. They are kept in the git stash"
    echo "!! (see: git stash list). Apply them by hand with: git stash pop"
  fi
}
trap put_back_local_changes EXIT

echo "==> Setting aside any local changes"
before=$(git stash list | wc -l)
git stash push -u -m "scanner-map-autoupdate-$(date +%s)" || true
[ "$(git stash list | wc -l)" -gt "$before" ] && stashed=1

echo "==> Pulling latest from git"
git pull --ff-only
put_back_local_changes

echo "==> Installing Node dependencies"
npm install --omit=dev || npm install

echo "==> Running database migrations"
node scripts/migrate.js || echo "!! migrate step reported an issue (continuing)"

echo "==> New version: $(node -e "console.log(require('./package.json').version)" 2>/dev/null || echo unknown)"
echo "==> Update complete. Restart Scanner Map to apply."
