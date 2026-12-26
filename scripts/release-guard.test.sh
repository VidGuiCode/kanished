#!/usr/bin/env bash
# Tests scripts/release-guard.sh with a bare repository as origin and a stand-in for gh.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failed=0

# Nothing from the configuration or the hook that runs this test may reach the repositories below.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

mkdir "$tmp/bin"
cat > "$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
[ "$1 $2 $3" = "api --paginate repos/owner/name/releases?per_page=100" ] || exit 9
cat "$RELEASES"
[ -z "${GH_FAILS:-}" ] || { echo "gh: no answer" >&2; exit 1; }
GH
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH" GITHUB_REPOSITORY=owner/name RELEASES="$tmp/releases"

git init -q --bare "$tmp/origin"
git init -q "$tmp/work"
cd "$tmp/work"
git checkout -q -b main
git remote add origin "$tmp/origin"
commit() { git commit -q --allow-empty -m "$1"; }
commit one
git tag -a v0.1.0 -m one
commit two
git tag v0.2.0
git push -q origin main v0.1.0 v0.2.0
git checkout -q -b feature
commit three
git tag -a v0.3.0 -m three
git push -q origin v0.3.0

# check <name> <expected exit code> <part of the message> <tag> [releases as "<tag> <draft>"]
check() {
    local name="$1" want="$2" message="$3" tag="$4" status=0
    shift 4
    : > "$RELEASES"
    [ "$#" -eq 0 ] || printf '%s\n' "$@" > "$RELEASES"
    bash "$here/release-guard.sh" "$tag" >"$tmp/out" 2>&1 || status=$?
    if [ "$status" -ne "$want" ] || ! grep -Fq -- "$message" "$tmp/out"; then
        printf 'FAIL %s: exit %s, output "%s"\n' "$name" "$status" "$(cat "$tmp/out")" >&2
        failed=1
    fi
}

git checkout -q --detach v0.2.0
check "the newest commit of main" 0 "may be released" v0.2.0
git checkout -q --detach v0.1.0
check "an older commit of main, annotated tag" 0 "may be released" v0.1.0 "v0.2.0 false" "v0.1.0-rc.1 false" "v0x1.0 false"
check "a draft that a failed run left" 0 "may be released" v0.1.0 "v0.1.0 true"
check "already released" 1 "already released" v0.1.0 "v0.2.0 false" "v0.1.0 false"
GH_FAILS=1 check "gh fails" 1 "gh: no answer" v0.1.0
check "a tag that is not on origin" 1 "points to nothing" v0.4.0

git checkout -q --detach v0.3.0
check "a commit that is not on main" 1 "not on main" v0.3.0
# main was pushed late: the same run works when it is started again.
git -C "$tmp/origin" update-ref refs/heads/main v0.3.0^{commit}
check "main was pushed after the tag" 0 "may be released" v0.3.0

git push -q --force origin v0.2.0^{commit}:refs/tags/v0.3.0
check "the tag was moved" 1 "was moved" v0.3.0

git remote set-url origin "$tmp/nowhere"
check "origin does not answer" 128 "$tmp/nowhere" v0.3.0

[ "$failed" -eq 0 ] && echo "release-guard.test: ok"
exit "$failed"
