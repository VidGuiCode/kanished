#!/usr/bin/env bash
# Tests scripts/image-size.sh with a stand-in for Docker.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
wrong=0

mkdir "$tmp/bin"
cat > "$tmp/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
echo "$*" >> "$CALLS"
case "$*" in
"create kanished:ci") [ "${FAILS:-}" != create ] || { echo "no such image" >&2; exit 1; }; echo box1 ;;
"export box1") head -c 12345 /dev/zero; [ "${FAILS:-}" != export ] || { echo "export broke off" >&2; exit 1; } ;;
"rm -v box1") echo box1 ;;
*) echo "unexpected: docker $*" >&2; exit 9 ;;
esac
DOCKER
chmod +x "$tmp/bin/docker"
export PATH="$tmp/bin:$PATH" CALLS="$tmp/calls"

# check <name> <expected exit code> <expected output> <expected calls of Docker> [arguments...]
check() {
    local name="$1" code="$2" out="$3" calls="$4" got rc=0
    shift 4
    : > "$CALLS"
    got="$(bash "$here/image-size.sh" "$@" 2>/dev/null)" || rc=$?
    if [ "$rc" != "$code" ] || [ "$got" != "$out" ] || [ "$(paste -sd, "$CALLS")" != "$calls" ]; then
        echo "FAIL $name: exit $rc, output \"$got\", calls \"$(paste -sd, "$CALLS")\"" >&2
        wrong=1
    fi
}

check "the size of the files" 0 12345 "create kanished:ci,export box1,rm -v box1" kanished:ci
# A part of the files must never pass as a small image.
FAILS="export" check "an export that breaks off" 1 "" "create kanished:ci,export box1,rm -v box1" kanished:ci
FAILS="create" check "no such image" 1 "" "create kanished:ci" kanished:ci
check "no image named" 2 "" ""

[ "$wrong" -eq 0 ] && echo "image-size.test: ok"
exit "$wrong"
