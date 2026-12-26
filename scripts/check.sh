#!/usr/bin/env bash
# Quality checks for the Go stack (docs/CONVENTIONS.md §Verification commands). Runs in order and
# stops at the first failure. Dev tools run with `go run <pkg>@<version>` at pinned versions
# (docs/DECISIONS.md D-005): they are not in go.mod and never in the binary.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

STATICCHECK_VERSION="v0.8.2"
GOVULNCHECK_VERSION="v1.10.0"
ACTIONLINT_VERSION="v1.7.12"

# Coverage gate (TESTING.md): Go total >= 80% excluding cmd/kanished (main wiring); web thresholds
# are in web/vitest.config.ts. Never lower the gate.
COVERAGE_GATE_PCT="80"

# Rules that a search can prove (P5-02a), first because they take no time. Tests are not searched: they need
# clients, and random numbers that they can repeat. Comment lines may name what is forbidden.
# usage: forbid <rule> <file pattern> <regex> <regex of "file:line:text" that is allowed> <folder>...
forbid() {
    local rule="$1" files="$2" pattern="$3" allowed="$4" hits
    shift 4
    # grep ends with 1 when it finds nothing. Anything above is an error, for example a folder that is gone.
    hits="$(grep -rnE --include="$files" --exclude='*_test.go' --exclude='*.test.ts' -- "$pattern" "$@" || [ $? -eq 1 ])"
    hits="$(printf '%s' "$hits" | grep -vE "^[^:]+:[0-9]+:[[:space:]]*//|$allowed" || [ $? -eq 1 ])"
    if [ -n "$hits" ]; then
        printf 'check: rules — %s:\n%s\n' "$rule" "$hits" >&2
        exit 1
    fi
}
# net and net/http keep their names, or the first pattern would not see them.
forbid "the server makes no outgoing connections" '*.go' \
    '\bhttp\.(Get|Head|Post|PostForm|NewRequest|NewRequestWithContext|Client|Transport|DefaultClient|DefaultTransport)\b|\bnet\.(Dial|Lookup|Resolver|DefaultResolver)|\btls\.(Dial|Client\()|\bsmtp\.|\bexec\.Command|\bos\.StartProcess|\bsyscall\.(Socket|Connect|Exec|ForkExec|StartProcess)\b|"net/(http/httputil|rpc)|\b(StreamableClient|SSEClient|Command)Transport\b|^(import)?[[:space:]]+[A-Za-z0-9_.]+[[:space:]]+"net(/http)?"' \
    '^internal/(bridge|loadtest)/|^cmd/kanished/main\.go:[0-9]+:[[:space:]]+client := &http\.Client\{Timeout: 3 \* time\.Second, Transport: &http\.Transport\{\}\}$' internal cmd # main.go: the health check asks its own server
WEB='*.[jtm]*' # .ts, .mjs and what else esbuild takes as code
forbid "random numbers come from crypto/rand" '*.go' '"math/rand(/v2)?"' '^internal/loadtest/' internal cmd
forbid "random numbers come from crypto.getRandomValues" "$WEB" 'Math\.random' '^$' web/src # '^$': none is allowed
forbid "DOM is never built from text, and text is never code" "$WEB" \
    'innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|createContextualFragment|document\.write|srcdoc|DOMParser|\beval\(|\bFunction\(' \
    '^web/src/ui/dom\.ts:[0-9]+:const bannedAttrs = ' web/src # the list of what h() refuses
echo "check: rules ok"

# web checks (P0-02): npm ci, typecheck, lint, test, build — before the Go checks, because
# go:embed needs web/dist to exist.
(cd web && npm ci --no-audit --no-fund && npm run check)
echo "check: web (npm ci, tsc, eslint, vitest, esbuild) ok"

# e2e (P1-13): real Chromium against a real `kanished serve` (random port, temp data dir); the
# teardown scans the data dir and the server log for plaintext. `playwright install` is a fast no-op
# once the browser is present.
(cd web && npx playwright install chromium && npm run e2e)
echo "check: e2e (playwright) ok"

unformatted="$(gofmt -l .)"
if [ -n "$unformatted" ]; then
    echo "check: gofmt — unformatted files:" >&2
    printf '  %s\n' $unformatted >&2
    exit 1
fi
echo "check: gofmt ok"

# Go packages: ./... but not web/node_modules (npm's folder, not our code).
GO_PKGS="$(go list ./... | grep -v '/node_modules/')"

go vet $GO_PKGS
echo "check: go vet ok"

go run "honnef.co/go/tools/cmd/staticcheck@${STATICCHECK_VERSION}" $GO_PKGS
echo "check: staticcheck ${STATICCHECK_VERSION} ok"

mkdir -p build
go test -coverprofile=build/coverage.out $GO_PKGS
echo "check: go test ok"

# Total coverage over all packages except cmd/kanished.
grep -v '^github.com/VidGuiCode/kanished/cmd/kanished' build/coverage.out > build/coverage.app.out
total="$(go tool cover -func=build/coverage.app.out | tail -1 | awk '{print $NF}' | tr -d '%')"
echo "check: go coverage total ${total}% (gate ${COVERAGE_GATE_PCT}%)"
awk -v t="$total" -v g="$COVERAGE_GATE_PCT" 'BEGIN { exit !(t >= g) }' || {
    echo "check: go coverage ${total}% is below the ${COVERAGE_GATE_PCT}% gate" >&2
    exit 1
}

go run "golang.org/x/vuln/cmd/govulncheck@${GOVULNCHECK_VERSION}" $GO_PKGS
echo "check: govulncheck ${GOVULNCHECK_VERSION} ok"

# The scripts of the release workflow (.github/workflows/release.yml).
for script_test in scripts/*.test.sh; do
    bash "$script_test"
done
echo "check: release scripts ok"

go run "github.com/rhysd/actionlint/cmd/actionlint@${ACTIONLINT_VERSION}"
echo "check: actionlint ${ACTIONLINT_VERSION} ok"

echo "check: all checks passed"
