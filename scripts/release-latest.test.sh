#!/usr/bin/env bash
# Tests scripts/release-latest.sh with a stand-in for gh. A release is "<tag> <draft> <prerelease>".
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failed=0

mkdir "$tmp/bin"
cat > "$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
[ "$1 $2 $3" = "api --paginate repos/owner/name/releases?per_page=100" ] || exit 9
cat "$RELEASES"
[ -z "${GH_FAILS:-}" ]
GH
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" GITHUB_REPOSITORY=owner/name RELEASES="$tmp/releases"

# check <name> <expected exit code> <expected stdout> <tag> [releases]
check() {
    local name="$1" want="$2" stdout="$3" tag="$4" got status=0
    shift 4
    : > "$RELEASES"
    [ "$#" -eq 0 ] || printf '%s\n' "$@" > "$RELEASES"
    got="$(bash "$here/release-latest.sh" "$tag" 2>"$tmp/err")" || status=$?
    if [ "$status" -ne "$want" ] || [ "$got" != "$stdout" ]; then
        printf 'FAIL %s: exit %s, stdout "%s", stderr "%s"\n' "$name" "$status" "$got" "$(cat "$tmp/err")" >&2
        failed=1
    fi
}

check "the first release" 0 v0.1.0 v0.1.0 "v0.1.0 false false"
check "the next release" 0 v0.2.0 v0.2.0 "v0.2.0 false false" "v0.1.0 false false"
check "an old release that runs again" 0 v0.2.0 v0.1.0 "v0.1.0 false false" "v0.2.0 false false"
check "10 is more than 9" 0 v0.10.0 v0.9.0 "v0.9.0 false false" "v0.10.0 false false" "v0.2.0 false false"
check "drafts, candidates and other tags do not count" 0 v1.0.0 v1.0.0 "v1.3.0 true false" "v1.2.0 false true" \
    "v1.1.0-rc.1 false false" "v9 false false" "v9.9.9x false false" "nightly false false" "v1.0.0 false false"
check "the new release is not in the list yet" 1 "" v0.2.0 "v0.1.0 false false"
check "the new release is still a draft" 1 "" v0.2.0 "v0.2.0 true false" "v0.1.0 false false"
check "no release" 1 "" v0.1.0
GH_FAILS=1 check "gh fails" 1 "" v0.1.0 "v0.1.0 false false"

[ "$failed" -eq 0 ] && echo "release-latest.test: ok"
exit "$failed"
