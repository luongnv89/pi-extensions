#!/usr/bin/env bash
# Run a check for every extension touched by the given paths.
# Usage: scripts/check-extensions.sh <typecheck|test> [paths...]
# With no paths, every extension is checked.
set -euo pipefail

mode="${1:?usage: check-extensions.sh <typecheck|test> [paths...]}"
shift
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

if [ "$#" -eq 0 ]; then
  dirs=$(find extensions -mindepth 1 -maxdepth 1 -type d | sort)
else
  dirs=$(printf '%s\n' "$@" | sed -n 's#^\(extensions/[^/]*\)/.*#\1#p' | sort -u)
fi

status=0
for dir in $dirs; do
  [ -f "$dir/package.json" ] || continue
  case "$mode" in
    typecheck)
      [ -f "$dir/tsconfig.json" ] || continue
      if [ ! -x "$dir/node_modules/.bin/tsc" ]; then
        echo "$dir: dependencies missing, run: (cd $dir && npm ci)" >&2
        status=1
        continue
      fi
      echo "typecheck $dir"
      (cd "$dir" && ./node_modules/.bin/tsc --noEmit -p .) || status=1
      ;;
    test)
      if node -e "process.exit(require('./$dir/package.json').scripts?.test ? 0 : 1)"; then
        echo "test $dir"
        # Some test scripts import dist/ without building it first.
        (cd "$dir" && npm run build --if-present --silent && npm test --silent) || status=1
      elif ls "$dir"/test/*.test.mjs >/dev/null 2>&1; then
        echo "test $dir"
        (cd "$dir" && node --test test/*.test.mjs) || status=1
      fi
      ;;
    *)
      echo "unknown mode: $mode" >&2
      exit 2
      ;;
  esac
done
exit "$status"
