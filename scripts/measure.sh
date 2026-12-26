#!/usr/bin/env bash
# Builds the image and measures what the product promises about it (docs/TESTING.md §6.2): its size, how long a
# container takes to start, the memory of an idle one, and what it answers when its disk is full. Prints a table;
# the exit code is 1 when a check fails. Needs Docker, curl, and the ports 8095 and 8096. Not part of verify.sh.
# Usage: bash scripts/measure.sh
set -euo pipefail
export LC_ALL=C # else mawk reads and prints a decimal comma in some languages

cd "$(git rev-parse --show-toplevel)"
image=kanished:measure
tmp=build/measure
name="kanished-measure-$$" # not the name of a container that somebody else started
idle="$name-idle"
full="$name-full"
rows=()
failed=0

fail() {
    echo "measure: FAILED: $1" >&2
    exit 1
}

b64u() { base64 | tr '+/' '-_' | tr -d '=\r\n'; }
now_ms() { echo $(($(date +%s%N) / 1000000)); }

# row <check> <target> <measured> <1 when it passes, else 0>
row() {
    local pass=yes
    if [ "$4" != 1 ]; then
        pass=NO
        failed=1
    fi
    rows+=("| $1 | $2 | $3 | $pass |")
}

# start <container> <port> [docker options...] runs the image and waits until it answers.
start() {
    local container="$1" port="$2" end
    shift 2
    docker run -d --rm --name "$container" -p "127.0.0.1:$port:8080" "$@" "$image" >/dev/null ||
        fail "docker run $container"
    end=$(($(now_ms) + 10000))
    until curl -fsS --max-time 1 -o /dev/null "http://127.0.0.1:$port/healthz" 2>/dev/null; do
        [ "$(now_ms)" -lt "$end" ] || fail "no answer from port $port within 10 s"
        sleep 0.02
    done
}

# source_name names what docker build takes: the files of the working copy, also those that are not in the commit.
source_name() {
    local commit changes
    commit="$(git rev-parse --short HEAD)" || return
    changes="$(git status --porcelain --untracked-files=normal)" || return
    echo "Commit $commit${changes:+ with changes that are not committed}"
}

# request <curl arguments...> puts the answer into $tmp/answer and prints its status, 000 when there is none.
request() { curl -sS --max-time 30 -o "$tmp/answer" -w '%{http_code}' "$@" 2>/dev/null || true; }

# create_room <port> sets room and secret, the one of its join link.
create_room() {
    local role hashes=""
    for role in view owner edit; do
        head -c 32 /dev/urandom >"$tmp/secret"
        hashes+="${hashes:+,}\"$role\":\"$(sha256sum <"$tmp/secret" | cut -c1-64)\""
    done
    secret="$(b64u <"$tmp/secret")"
    [ "$(request -H 'Content-Type: application/json' -d "{\"secretHashes\":{$hashes}}" "http://127.0.0.1:$1/api/v1/rooms")" = 201 ] ||
        fail "create a room: $(head -c 300 "$tmp/answer")"
    room="$(sed -n 's/.*"roomId":"\([^"]*\)".*/\1/p' "$tmp/answer")"
    [ -n "$room" ] || fail "create a room: no roomId"
}

# What Docker says is judged. A Docker that keeps images in containerd counts the compressed copy too, so the size of
# the files alone, as a tar archive, is there as well. Sets files.
measure_size() {
    local size
    size="$(docker image inspect "$image" --format '{{.Size}}')"
    docker create --name "$name" "$image" >/dev/null
    files="$(docker export "$name" | wc -c)"
    docker rm -v "$name" >/dev/null
    # 20 MB and not 20 MiB: it is the smaller of the two.
    row "Image size" "< 20,000,000 bytes" "$size bytes (its files: $files)" $((size < 20000000))
}

# The time from "docker run" to the first answer, with the work of Docker itself.
measure_start() {
    local times=() from median i
    for i in 1 2 3 4 5; do
        from="$(now_ms)"
        start "$name" 8095
        times+=($(($(now_ms) - from)))
        docker stop "$name" >/dev/null
        # --rm goes on for a moment after the stop, and the name is in use until then.
        while docker container inspect "$name" >/dev/null 2>&1; do sleep 0.05; done
    done
    median="$(printf '%s\n' "${times[@]}" | sort -n | sed -n 3p)"
    row "Container start, median of 5" "< 1000 ms" "$median ms (${times[*]})" $((median < 1000))
}

# kib <"12.34MiB"> prints whole KiB, rounded up.
kib() {
    awk -v v="$1" 'BEGIN {
        n = v + 0
        if (n <= 0 || v !~ /^[0-9.]+(KiB|MiB|GiB)$/) exit 1
        k = n * (v ~ /GiB/ ? 1048576 : v ~ /MiB/ ? 1024 : 1)
        printf "%d", (k > int(k)) ? int(k) + 1 : k
    }'
}

# Docker counts the program file only for the container that reads it first, as after a reboot, and here it has been
# read before. To take it out of memory again needs root, so all files of the image ($files) are added to the reading.
measure_memory() {
    local worst=0 worst_text="" text n i sum
    start "$idle" 8095
    create_room 8095
    sleep 30
    for i in 1 2 3; do
        [ "$i" = 1 ] || sleep 5
        text="$(docker stats --no-stream --format '{{.MemUsage}}' "$idle")"
        text="${text%% *}"
        n="$(kib "$text")" || fail "docker stats says \"$text\""
        if [ "$n" -gt "$worst" ]; then
            worst="$n" worst_text="$text"
        fi
    done
    docker rm -fv "$idle" >/dev/null
    sum=$((worst * 1024 + files))
    row "Memory after a reboot, 30 s after one room" "< 30 MB (28.6 MiB)" \
        "at most $(awk -v n="$sum" 'BEGIN { printf "%.1f", n / 1048576 }') MiB: $worst_text (highest of 3) and the files of the image" \
        $((sum < 30000000))
}

# A data folder of 2 MB: changes are stored until there is no room, then the server says so, and the board can still
# be read.
measure_full_disk() {
    local url code n=0 read=0 health got ok=1 i
    start "$full" 8096 --tmpfs /data:size=2m,uid=65532,gid=65532
    create_room 8096
    url="http://127.0.0.1:8096/api/v1/rooms/$room"
    for ((i = 0; i < 100; i++)); do
        {
            printf '{"id":"%s","blob":"' "$(head -c 16 /dev/urandom | b64u)"
            { printf '\001'; head -c 45000 /dev/urandom; } | b64u
            printf '"}'
        } >"$tmp/event.json"
        code="$(request -H "Authorization: Bearer $secret" -H 'Content-Type: application/json' --data-binary "@$tmp/event.json" "$url/events")"
        [ "$code" = 201 ] || break
        n=$((n + 1))
    done
    [ "$code" = 507 ] && grep -q '"code":"storage_full"' "$tmp/answer" || ok=0
    got="$code $(sed -n 's/.*"code":"\([^"]*\)".*/\1/p' "$tmp/answer") after $n changes"
    health="$(request "http://127.0.0.1:8096/healthz")"
    case "$health" in 200 | 503) ;; *) ok=0 ;; esac
    # One answer holds only a part of a long history: read on after the last change of each.
    while code="$(request -H "Authorization: Bearer $secret" "$url/events?after=$read")"; do
        i="$(grep -o '"seq":[0-9]*' "$tmp/answer" | tail -n 1 | cut -d: -f2 || true)"
        [ "$code" = 200 ] && [ -n "$i" ] || break
        read="$i"
    done
    [ "$code" = 200 ] && [ "$n" -gt 0 ] && [ "$read" -eq "$n" ] || ok=0
    got+="; reading: $code, $read changes; /healthz: $health"
    docker logs "$full" >"$tmp/full.log" 2>&1 || ok=0
    if grep -qiE 'panic|fatal error' "$tmp/full.log"; then
        ok=0
        got+="; the log has a panic"
    fi
    # With --rm a server that ended is gone.
    [ "$(docker container inspect "$full" --format '{{.State.Running}}' 2>/dev/null)" = true ] || {
        ok=0
        got+="; the server ended"
    }
    docker rm -fv "$full" >/dev/null 2>&1 || true
    row "Full disk (2 MB)" "507 storage_full, still readable" "$got" "$ok"
}

# measure_all builds the image, measures and prints the table.
measure_all() {
    local source
    source="$(source_name)" # before the build: somebody can go on working
    docker build -t "$image" .
    measure_size
    measure_start
    measure_memory
    measure_full_disk

    echo
    echo "$source, Docker $(docker version --format '{{.Server.Version}} on {{.Server.Os}}/{{.Server.Arch}}'), $(date +%F)"
    echo
    echo "| Check | Target | Measured | Pass |"
    echo "|---|---|---|---|"
    printf '%s\n' "${rows[@]}"
    echo
    echo "Memory: Docker showed the lower number, because the program file was in memory already. After a reboot it counts the file too."
}

# scripts/measure.test.sh takes only the functions.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then return 0; fi

# Not the exit code of the cleanup: that of the script.
trap 'code=$?; docker rm -fv "$name" "$idle" "$full" >/dev/null 2>&1 || true; rm -rf "$tmp"; exit "$code"' EXIT
trap 'exit 130' INT TERM

[[ "$(date +%s%N)" =~ ^[0-9]{19}$ ]] || fail "run this script on Linux or in WSL"
docker version >/dev/null || fail "Docker does not answer"

rm -rf "$tmp"
mkdir -p "$tmp"
measure_all
exit "$failed"
