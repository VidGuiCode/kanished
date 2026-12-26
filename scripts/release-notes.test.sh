#!/usr/bin/env bash
# Tests scripts/release-notes.sh with a changelog of its own.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export CHANGELOG_FILE="$tmp/CHANGELOG.md"
failed=0

cat > "$CHANGELOG_FILE" <<'CHANGELOG'
# Changelog

## [Unreleased]
### Added
- Not out yet

## [2.1.0] - 2027-03-01

   

## [1.0.0] - 2027-02-01

### Added
- First stable version \n with a [link](https://example.com)

### Fixed
- A repair

## [1.0.0-rc.1] - 2027-01-20
- Candidate

## [10.4.0] - 2027-01-15
- Another version that ends in 0.4.0

## [0.4.0] - 2027-01-10
### Added
- The oldest version
  with a second line

CHANGELOG

# expect <name> <version> <expected output>: exit code 0 and exactly this output.
expect() {
    local got status=0
    got="$(bash "$here/release-notes.sh" "$2" 2>&1 && printf x)" || status=$?
    if [ "$status" -ne 0 ] || [ "$got" != "$3"$'\n'x ]; then
        printf 'FAIL %s (exit %s)\n--- got\n%s\n--- want\n%s\n' "$1" "$status" "$got" "$3" >&2
        failed=1
    fi
}

# refuse <name> <expected exit code> <expected message> [arguments]: nothing on stdout.
refuse() {
    local name="$1" want="$2" message="$3" out status=0
    shift 3
    out="$(bash "$here/release-notes.sh" "$@" 2>"$tmp/err")" || status=$?
    if [ "$status" -ne "$want" ] || [ -n "$out" ] || [ "$(cat "$tmp/err")" != "$message" ]; then
        printf 'FAIL %s: exit %s, stdout "%.80s", stderr "%s"\n' "$name" "$status" "$out" "$(cat "$tmp/err")" >&2
        failed=1
    fi
}

expect "a section in the middle" 1.0.0 '### Added
- First stable version \n with a [link](https://example.com)

### Fixed
- A repair'
expect "the last section, with a leading v" v0.4.0 '### Added
- The oldest version
  with a second line'
expect "a release candidate" v1.0.0-rc.1 '- Candidate'
refuse "a missing section" 1 "release-notes: no CHANGELOG section for 2.0.0" 2.0.0
refuse "a section with only blank lines" 1 "release-notes: no CHANGELOG section for 2.1.0" 2.1.0
refuse "a dot is a dot" 1 "release-notes: no CHANGELOG section for 1.0x0" 1.0x0
refuse "no version" 2 "usage: bash scripts/release-notes.sh <version>"
refuse "only a v" 2 "usage: bash scripts/release-notes.sh <version>" v

cat > "$CHANGELOG_FILE" <<'CHANGELOG'
## [Unreleased]

## [0.3.0] - 2027-01-04
### Added

### Fixed

## [0.2.0] - 2027-01-03
- Once

## [0.2.0] - 2027-01-02
- Twice

## [0.1.0] - 2027-01-01
### Added
- See [the guide]

[the guide]: https://example.com/guide

## 0.0.9
- A heading without brackets

## [0.0.1] - 2026-12-01
- The first

[Unreleased]: https://example.com/compare/v0.3.0...HEAD
[0.0.1]: https://example.com/releases/v0.0.1
CHANGELOG
refuse "only headings" 1 "release-notes: the CHANGELOG section for 0.3.0 has headings but no entry" 0.3.0
refuse "two sections" 1 "release-notes: more than one CHANGELOG section for 0.2.0" 0.2.0
expect "a heading without brackets ends the section, a link of the notes stays" 0.1.0 '### Added
- See [the guide]

[the guide]: https://example.com/guide'
expect "the links of the versions are not notes" 0.0.1 '- The first'

# The limit of GitHub: 125,000 characters are fine, one more is not.
long="$(printf '%0125000d' 0)"
printf '## [3.0.0] - 2027-04-01\n%s\n## [3.0.1] - 2027-04-02\n%s0\n' "$long" "$long" > "$CHANGELOG_FILE"
expect "the longest notes" 3.0.0 "$long"
refuse "notes that are too long" 1 \
    "release-notes: the section for 3.0.1 has 125001 characters, GitHub takes at most 125000: shorten it" 3.0.1

[ "$failed" -eq 0 ] && echo "release-notes.test: ok"
exit "$failed"
