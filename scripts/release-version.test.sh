#!/usr/bin/env bash
# Tests scripts/release-version.sh.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
failed=0

# expect <tag> <version> <prerelease>
expect() {
    local got want="version=$2"$'\n'"prerelease=$3" status=0
    got="$(bash "$here/release-version.sh" "$1" 2>&1)" || status=$?
    if [ "$status" -ne 0 ] || [ "$got" != "$want" ]; then
        printf 'FAIL %s (exit %s)\n--- got\n%s\n--- want\n%s\n' "$1" "$status" "$got" "$want" >&2
        failed=1
    fi
}

refuse() {
    local out status=0
    out="$(bash "$here/release-version.sh" "$1" 2>/dev/null)" || status=$?
    if [ "$status" -ne 1 ] || [ -n "$out" ]; then
        printf 'FAIL "%s" must be refused: exit %s, stdout "%s"\n' "$1" "$status" "$out" >&2
        failed=1
    fi
}

expect v0.1.0 0.1.0 false
expect v1.20.300 1.20.300 false
expect v1.0.0-rc.1 1.0.0-rc.1 true

# shellcheck disable=SC2016  # the $(id) must stay text
for bad in "" 1.0.0 v1.0 v1.0.0.0 v01.0.0 v1.0.0x v1.0.0- v1.0.0-rc..1 v1.0.0+build "v1.0.0 " \
    'v1.0.0-$(id)' 'v1.0.0-"x"' $'v1.0.0\nprerelease=true'; do
    refuse "$bad"
done

[ "$failed" -eq 0 ] && echo "release-version.test: ok"
exit "$failed"
