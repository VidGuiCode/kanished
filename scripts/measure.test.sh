#!/usr/bin/env bash
# Tests what scripts/measure.sh says about the memory and the commit, with stand-ins for Docker and a repository of its
# own.
set -euo pipefail
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
wrong=0
# A git hook sets GIT_DIR, and the repository below has to be another one.
# shellcheck disable=SC2046
unset $(git rev-parse --local-env-vars)

unset LC_ALL
# shellcheck source=scripts/measure.sh
source "$(dirname "$0")/measure.sh"

expect() { # <name> <got> <want>
    if [ "$2" != "$3" ]; then
        printf 'FAIL %s\n--- got\n%s\n--- want\n%s\n' "$1" "$2" "$3" >&2
        wrong=1
    fi
}

expect "a decimal point in every language" "${LC_ALL-}" C

start() { :; }
create_room() { :; }
sleep() { :; }
docker() {
    local n
    case "$1" in
    image) echo 25000000 ;;
    build) echo 1 >"$work/repo/while-building" ;;
    version) echo "1.2 on linux/amd64" ;;
    esac
    [ "$1" = stats ] || return 0
    n="$(cat "$work/n")"
    echo $((n + 1)) >"$work/n"
    echo "${readings[$n]} / 15GiB"
}

# memory <files of the image in bytes> <reading>...: the row of the table and the exit code of the script.
memory() {
    files="$1" rows=() failed=0
    shift
    readings=("$@")
    echo 0 >"$work/n"
    measure_memory
    echo "${rows[0]} $failed"
}

# size <files of the image in bytes>: the row of the table, what the memory check takes over, and the exit code.
size() {
    bash() { [ "$*" = "scripts/image-size.sh kanished:measure" ] && echo "$bytes"; }
    bytes="$1" rows=() failed=0 files=""
    measure_size
    unset -f bash
    echo "${rows[0]} $files $failed"
}
expect "files just under 20 MB, whatever Docker says" "$(size 19999999)" \
    "| Files of the image | < 20,000,000 bytes | 19999999 bytes (Docker says 25000000) | yes | 19999999 0"
expect "files of 20 MB" "$(size 20000000)" \
    "| Files of the image | < 20,000,000 bytes | 20000000 bytes (Docker says 25000000) | NO | 20000000 1"

line="| Memory after a reboot, 30 s after one room | < 30 MB (28.6 MiB) | at most"
end="(highest of 3) and the files of the image"
expect "a small server" "$(memory 15600000 7.5MiB 9.5MiB 8MiB)" "$line 24.4 MiB: 9.5MiB $end | yes | 0"
expect "too much only with the program file" "$(memory 15600000 14MiB 14MiB 14MiB)" "$line 28.9 MiB: 14MiB $end | NO | 1"
expect "a program that grew" "$(memory 21000000 9MiB 9MiB 9MiB)" "$line 29.0 MiB: 9MiB $end | NO | 1"
expect "one byte below" "$(memory 29998975 1KiB 1KiB 1KiB)" "$line 28.6 MiB: 1KiB $end | yes | 0"
expect "30 MB" "$(memory 29998976 1KiB 1KiB 1KiB)" "$line 28.6 MiB: 1KiB $end | NO | 1"

cd "$work"
git init -q repo
cd repo
echo 1 >file
git add file
git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm first
commit="Commit $(git rev-parse --short HEAD)"
expect "a clean working copy" "$(source_name)" "$commit"
echo 2 >file
expect "a changed file" "$(source_name)" "$commit with changes that are not committed"
git add file
expect "a staged file" "$(source_name)" "$commit with changes that are not committed"
git reset -q --hard
git config status.showUntrackedFiles no
echo 1 >new
expect "a new file" "$(source_name)" "$commit with changes that are not committed"

measure_size() { :; }
measure_start() { :; }
measure_memory() { :; }
measure_full_disk() { rows+=("| a row |"); }
date() { echo 2026-01-02; }
# table: the line above the table, and its last row.
table() { rows=() && measure_all | grep -e '^Commit' -e '^| a'; }
expect "the table of a changed working copy" "$(table)" "$commit with changes that are not committed, Docker 1.2 on linux/amd64, 2026-01-02
| a row |"
git clean -qfd
expect "the table names what the build took" "$(table)" "$commit, Docker 1.2 on linux/amd64, 2026-01-02
| a row |"

[ "$wrong" -eq 0 ] && echo "measure.test: ok"
exit "$wrong"
