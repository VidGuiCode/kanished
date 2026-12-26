#!/usr/bin/env bash
# Tests scripts/build-binary.sh in a repository of its own, with a stand-in for go that writes down how it was called.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
failed=0

mkdir -p "$tmp/bin" "$tmp/repo/web/dist" "$tmp/repo/sub"
git init -q "$tmp/repo"
cat > "$tmp/bin/go" <<'GO'
#!/usr/bin/env bash
echo "$CGO_ENABLED $GOOS $GOARCH $PWD" > "$GO_CALL"
printf '[%s]' "$@" >> "$GO_CALL"
[ -z "${GO_FAILS:-}" ]
GO
chmod +x "$tmp/bin/go"
export PATH="$tmp/bin:$PATH" GO_CALL="$tmp/call"
# A folder below the root: the script must find the root by itself.
cd "$tmp/repo/sub"
root="$(git rev-parse --show-toplevel)"

# check <name> <expected exit code> <expected stdout> <arguments>
check() {
    local name="$1" want="$2" stdout="$3" got status=0
    shift 3
    rm -f "$GO_CALL"
    got="$(bash "$here/build-binary.sh" "$@" 2>"$tmp/err")" || status=$?
    if [ "$status" -ne "$want" ] || [ "$got" != "$stdout" ]; then
        printf 'FAIL %s: exit %s, stdout "%s", stderr "%s"\n' "$name" "$status" "$got" "$(cat "$tmp/err")" >&2
        failed=1
    fi
}

same() {
    if [ "$2" != "$3" ]; then
        printf 'FAIL %s\n--- got\n%s\n--- want\n%s\n' "$1" "$2" "$3" >&2
        failed=1
    fi
}

check "no web build" 1 "" linux amd64 1.2.3 out
same "no web build: the message says what to do" "$(grep -c 'run the web build first' "$tmp/err")" 1
same "no web build: go is not called" "$([ -e "$GO_CALL" ] && echo called)" ""

touch "$tmp/repo/web/dist/index.html"
check "linux" 0 out/kanished_1.2.3_linux_arm64 linux arm64 1.2.3 out
same "linux: the call of go" "$(cat "$GO_CALL")" "0 linux arm64 $root
[build][-trimpath][-ldflags][-s -w -X main.version=1.2.3][-o][out/kanished_1.2.3_linux_arm64][./cmd/kanished]"
same "the output folder is made" "$([ -d "$root/out" ] && echo yes)" yes
check "windows" 0 out/kanished_1.0.0-rc.1_windows_amd64.exe windows amd64 1.0.0-rc.1 out
GO_FAILS=1 check "a build that fails" 1 "" linux amd64 1.2.3 out
check "a missing argument" 2 "" linux amd64 1.2.3
for bad in "" v1.2.3 "1.2.3 -X main.other=1" ../1.2.3; do
    check "version '$bad'" 1 "" linux amd64 "$bad" out
    same "version '$bad': go is not called" "$([ -e "$GO_CALL" ] && echo called)" ""
done

[ "$failed" -eq 0 ] && echo "build-binary.test: ok"
exit "$failed"
