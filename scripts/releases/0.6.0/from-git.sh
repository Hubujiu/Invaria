#!/usr/bin/env bash
# Run from a trusted checkout of the release commit, including the base history.
# bash scripts/releases/0.6.0/from-git.sh RELEASE_DIR [PATH_TO_FULL_ZIP]
# The ZIP supplies pinned dependency archives only. Read reviewed digests from RELEASE_DIR.
set -euo pipefail
if (( $# < 1 || $# > 2 )); then
    echo "Usage: bash $0 RELEASE_DIR [PATH_TO_FULL_ZIP]" >&2
    exit 2
fi
export GIT_NO_REPLACE_OBJECTS=1
src=$(git rev-parse --show-toplevel)
release=$(cd "${1:?pass the path to the release folder}" && pwd -P)
base=ca3042b2abea6d2e7a8e508436256323cf9c7d9b
tree=$(git rev-parse --verify 'HEAD^{tree}')
zip=$(realpath -e -- "${2:-$release/Invaria-16.zip}")
git cat-file -e "$base^{commit}"
# Verify the one supplied archive now and the four independently generated ones at the end.
python3 -I - "$release" "$zip" <<'PY'
import hashlib
import sys
from pathlib import Path

folder = Path(sys.argv[1])
lines = (folder / 'Invaria-16.sha256').read_text().splitlines()
expected = {row[1]: row[0] for row in map(str.split, lines)}
if len(lines) != 4 or set(expected) != {
    'invaria-0.6.0.tgz', 'Invaria-16.zip', 'Invaria-16-reader.zip', 'Invaria-16.html'
}:
    sys.exit('Expected the 0.6.0 release manifest')
with open(sys.argv[2], 'rb') as archive:
    if hashlib.file_digest(archive, 'sha256').hexdigest() != expected['Invaria-16.zip']:
        sys.exit('Full archive SHA-256 mismatch')
PY
(cd "$release" && sha256sum --quiet -c Invaria-0.6.0.patch.sha256)
if [[ -z "${INVARIA_GO:-}" && -x "$src/.invaria/go/bin/go" ]]; then
    export INVARIA_GO="$src/.invaria/go/bin/go"
fi
tmp=$(mktemp -d)
tmp=$(realpath "$tmp")
cleanup() { python3 -I -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$tmp"; }
trap cleanup EXIT
unset NODE_PATH NODE_OPTIONS PYTHONPATH VIRTUAL_ENV INVARIA_ASSETS GIT_INDEX_FILE GIT_DIR GIT_WORK_TREE
export HOME="$tmp/home" XDG_CACHE_HOME="$tmp/cache" npm_config_cache="$tmp/empty-cache" npm_config_offline=true
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
mkdir -p "$HOME"
cd "$tmp"
git -c core.hooksPath=/dev/null clone --quiet --no-local --no-checkout --no-tags "$src" fresh
cd fresh
git config maintenance.auto false
git config gc.auto 0
git config core.autocrlf false
git config core.hooksPath /dev/null
git checkout --quiet --detach "$base"
git apply --whitespace=error-all --check --index "$release/Invaria-0.6.0.patch"
git apply --index "$release/Invaria-0.6.0.patch"
if [[ $(git write-tree) != "$tree" ]]; then
    echo "The patch does not restore the trusted checkout tree $tree" >&2
    exit 1
fi
for dir in node_modules integrations/mcp/node_modules compiler/test/drizzle/node_modules output .invaria "$npm_config_cache"; do
    test ! -e "$dir"
done
echo "PASS fresh local clone, base $base plus patch yields $tree"
unzip -q "$zip" 'Invaria/vendor/*' -d "$tmp"
export INVARIA_ASSETS="$tmp/Invaria/vendor"
test ! -e "$tmp/Invaria/reports"
test ! -e "$tmp/Invaria/node_modules"
python3 -I compiler/assets.py --out "$INVARIA_ASSETS"
npm cache add --offline --ignore-scripts "$INVARIA_ASSETS"/npm/*.tgz "$INVARIA_ASSETS"/build/*.tgz
npm ci --offline --no-audit --no-fund --ignore-scripts
npm ci --prefix integrations/mcp --offline --no-audit --no-fund --ignore-scripts
npm ci --prefix compiler/test/drizzle --offline --no-audit --no-fund --ignore-scripts
python3 -I compiler/setup.py --offline --assets "$INVARIA_ASSETS"
echo 'PASS fresh dependencies from verified vendor archives only, no prebuilt reports'
npm run eval:sync
npm run verify:all
npm run test:mcp:tokens
cmp output/prod/mcp-tokens.json docs/gate/evidence/mcp-tokens.json
cmp output/focused/replay.json docs/gate/evidence/focused-replay.json
cmp output/focused/reflect-runtime.json docs/gate/evidence/focused-reflect-runtime.json
npm run test:reports -- --reviewed
node scripts/review/build.mjs
node scripts/review/build.mjs output/Invaria-review.html --check
node --test scripts/review/test.mjs
cmp output/Invaria-review.html "$release/Invaria-review.html"
node scripts/review/check.mjs output/Invaria-review.html
echo 'PASS independently rebuilt offline review page and eight exact downloads'
python3 -I compiler/release.py --assets "$INVARIA_ASSETS" --out "$tmp/package"
(cd "$tmp/package" && sha256sum --check "$release/Invaria-16.sha256")
unzip -q "$tmp/package/Invaria-16-reader.zip" -d "$tmp"
reader="$tmp/Invaria-16-reader"
(cd "$reader" && sha256sum --quiet -c SHA256SUMS)
node scripts/releases/0.6.0/reader-tokens.mjs "$reader" . > "$tmp/terminal.json"
cmp "$tmp/terminal.json" scripts/releases/0.6.0/reader-tokens.json
echo 'PASS 13 independent find and route requests, raw CLI output and terminal costs'
git diff --quiet
test "$(git write-tree)" = "$tree"
echo 'PASS regenerated CLI, reader, interactive map and full ZIP from Git plus offline archives'
