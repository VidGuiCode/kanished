#!/usr/bin/env bash
# Runs the reverse-proxy examples of deploy/ with the local image kanished:dev and checks each one through the
# proxy: live updates, a large board, the address that AI apps sign in at, a real MCP call, and that the server
# knows the proxy (docs/TESTING.md §2). Needs Docker with Compose 2.24.4 or newer, Go, curl, and port 8081.
# Not part of verify.sh. Usage: bash scripts/test-proxies.sh
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
tmp=build/test-proxies
url=http://localhost:8081
example=https://board.example.com # only a value that has to come back; nothing is sent there
export KANISHED_IMAGE=kanished:dev KANISHED_SITE="$url" KANISHED_HOST=board.example.com KANISHED_ACME_EMAIL=nobody@example.com
export TEST_PUBLIC_URL=

proxy=""
stream=""
files=()

fail() {
    echo "proxy ${proxy:-test}: FAILED: $1" >&2
    if [ "${#files[@]}" -gt 0 ]; then
        compose logs --tail 30 >&2 || true
    fi
    exit 1
}

compose() {
    docker compose -p kanished-proxy-test "${files[@]}" "$@"
}

stop_stream() {
    if [ -n "$stream" ]; then
        kill "$stream" 2>/dev/null || true
        wait "$stream" 2>/dev/null || true
        stream=""
    fi
}

down() {
    stop_stream
    if [ "${#files[@]}" -gt 0 ]; then
        compose down -v --timeout 5 >/dev/null 2>&1 || echo "could not remove the containers of $proxy" >&2
        files=()
    fi
}

# Not the exit code of the cleanup: that of the test.
trap 'code=$?; down; rm -rf "$tmp"; exit "$code"' EXIT
trap 'exit 130' INT TERM

b64u() { base64 | tr '+/' '-_' | tr -d '=\r\n'; }

# up <proxy> [another compose file] starts the example, or starts all of it again.
up() {
    proxy="$1"
    files=(-f "deploy/$1/docker-compose.yml")
    if [ "$1" = traefik ]; then
        files+=(-f deploy/traefik/docker-compose.test.yml)
    fi
    files+=(-f "$tmp/$1.yml")
    if [ -n "${2:-}" ]; then
        files+=(-f "$2")
    fi
    compose up -d --quiet-pull --force-recreate >"$tmp/up.log" 2>&1 || { cat "$tmp/up.log" >&2; fail "docker compose up"; }
    local end=$((SECONDS + 20))
    until [ "$(curl -fsS --max-time 5 "$url/healthz" 2>/dev/null | tr -d '\r\n')" = '{"status":"ok"}' ]; do
        [ "$SECONDS" -lt "$end" ] || fail "no healthy answer from $url/healthz within 20 s"
        sleep 0.5
    done
}

# request <expected status> <what> <curl arguments...>; the answer is in $tmp/answer.
request() {
    local want="$1" what="$2" got
    shift 2
    got="$(curl -sS --max-time 30 -o "$tmp/answer" -D "$tmp/headers" -w '%{http_code}' "$@")" || fail "$what: no answer"
    [ "$got" = "$want" ] || fail "$what: status $got, want $want: $(head -c 300 "$tmp/answer")"
}

# origin <address>: AI apps are told to sign in there.
origin() {
    request 200 "OAuth metadata" "$url/.well-known/oauth-protected-resource"
    grep -q "\"resource\":\"$1/" "$tmp/answer" || fail "the OAuth metadata does not name $1: $(cat "$tmp/answer")"
    request 401 "/mcp without a token" -X POST -H 'Content-Type: application/json' -d '{}' "$url/mcp"
    grep -i '^www-authenticate:' "$tmp/headers" | grep -q "\"$1/" || fail "WWW-Authenticate does not name $1"
}

warned() { compose logs kanished 2>&1 | grep -q "X-Forwarded-For ignored"; }

# create_room sets room, view, edit and owner.
create_room() {
    local role secret hashes=""
    for role in view edit owner; do
        head -c 32 /dev/urandom >"$tmp/secret"
        secret="$(b64u <"$tmp/secret")"
        hashes+="${hashes:+,}\"$role\":\"$(sha256sum <"$tmp/secret" | cut -c1-64)\""
        printf -v "$role" '%s' "$secret"
    done
    request 201 "create a room" -H 'Content-Type: application/json' -d "{\"secretHashes\":{$hashes}}" "$url/api/v1/rooms"
    room="$(sed -n 's/.*"roomId":"\([^"]*\)".*/\1/p' "$tmp/answer")"
    [ -n "$room" ] || fail "create a room: no roomId"
}

# live_event: a change reaches an open board within two seconds, so the proxy does not hold it back.
live_event() {
    : >"$tmp/stream"
    curl -sN -H "Authorization: Bearer $view" "$url/api/v1/rooms/$room/stream?after=0" >"$tmp/stream" 2>/dev/null &
    stream=$!
    local end=$((SECONDS + 5)) start blob
    until [ -s "$tmp/stream" ]; do # its first message
        [ "$SECONDS" -lt "$end" ] || fail "the live stream sends nothing"
        sleep 0.05
    done
    blob="$({ printf '\001'; head -c 44 /dev/urandom; } | b64u)"
    start="$(date +%s%N)"
    request 201 "post an event" -H "Authorization: Bearer $edit" -H 'Content-Type: application/json' \
        -d "{\"id\":\"$(head -c 16 /dev/urandom | b64u)\",\"blob\":\"$blob\"}" "$url/api/v1/rooms/$room/events"
    until grep -q '^event: event' "$tmp/stream"; do
        [ $(($(date +%s%N) - start)) -lt 2000000000 ] || fail "the event did not reach the live stream within 2 s"
        sleep 0.02
    done
    live_ms=$((($(date +%s%N) - start) / 1000000))
    stop_stream
}

# large_board: the largest upload that Kanished takes, 8 MiB with the JSON around it, passes the proxy.
large_board() {
    { printf '{"upToSeq":1,"blob":"'; { printf '\001'; head -c 6290687 /dev/urandom; } | b64u; printf '"}'; } >"$tmp/board.json"
    request 204 "store a board of 8 MiB" -X PUT -H "Authorization: Bearer $edit" -H 'Content-Type: application/json' \
        --data-binary "@$tmp/board.json" "$url/api/v1/rooms/$room/snapshot"
}

# mcp_calls: an AI app creates, reads and moves cards through the proxy. Its speed does not matter here.
mcp_calls() {
    "$tmp/kanished-load" -url "$url" -rooms 1 -cards 5 -rate 5 -duration 5s -warmup 0s -subscribers 1 -bridge=false \
        >"$tmp/load.md" 2>&1 || true
    local check
    for check in '`/mcp` errors' 'SSE errors'; do
        grep -F "| $check |" "$tmp/load.md" | grep -q '| 0 | Pass |' || { cat "$tmp/load.md" >&2; fail "$check"; }
    done
}

check_proxy() {
    local started=$SECONDS
    TEST_PUBLIC_URL="" up "$1"
    create_room
    live_event
    large_board
    origin "$url"
    mcp_calls
    request 204 "burn the room" -X DELETE -H "Authorization: Bearer $owner" "$url/api/v1/rooms/$room"
    request 404 "the burned room" -H "Authorization: Bearer $owner" "$url/api/v1/rooms/$room"
    if warned; then
        fail "the server does not know the proxy: $(compose logs kanished 2>&1 | grep "X-Forwarded-For ignored")"
    fi
    TEST_PUBLIC_URL="$example" up "$1"
    origin "$example"
    down
    echo "proxy $1: ok (live update after $live_ms ms, $((SECONDS - started)) s)"
}

docker image inspect kanished:dev >/dev/null 2>&1 || {
    echo "The image kanished:dev is missing. Run this first: docker build -t kanished:dev ." >&2
    exit 1
}
if docker network inspect kanished >/dev/null 2>&1; then
    echo "The Docker network \"kanished\" exists: another Kanished runs here. Stop it first (docker compose down)." >&2
    exit 1
fi

rm -rf "$tmp"
mkdir -p "$tmp"
# The examples run as they are, with these differences: the port on this computer, a volume that can be deleted, and
# limits that a load tool does not reach.
for p in caddy traefik nginx; do
    cat >"$tmp/$p.yml" <<YAML
volumes:
  kanished-data:
    name: kanished-proxy-test-data
services:
  kanished:
    environment:
      KANISHED_PUBLIC_URL: "\${TEST_PUBLIC_URL}"
      KANISHED_RATE_LIMIT: 100000/min
      KANISHED_RATE_LIMIT_TOKEN: 100000/min
YAML
done
printf '  caddy:\n    ports: !override ["127.0.0.1:8081:8081"]\n' >>"$tmp/caddy.yml"
printf '  nginx:\n    ports: !override ["127.0.0.1:8081:80"]\n' >>"$tmp/nginx.yml"
cat >"$tmp/unknown-proxy.yml" <<'YAML'
services:
  kanished:
    environment:
      KANISHED_TRUSTED_PROXIES: ""
YAML
go build -o "$tmp/kanished-load" ./cmd/kanished-load

check_proxy caddy
check_proxy traefik
check_proxy nginx

# The same without the setting: the warning has to be there, or its absence above says nothing.
up nginx "$tmp/unknown-proxy.yml"
create_room
warned || fail "KANISHED_TRUSTED_PROXIES is empty, but the server gives no warning"
down
echo "proxy nginx (untrusted): warning found, ok"
