#!/usr/bin/env bash
# Prints the CHANGELOG.md section of one version without its heading: the notes of the GitHub release.
# Usage: bash scripts/release-notes.sh <version>   (with or without a leading v)
# CHANGELOG_FILE reads another file (used by the test).
set -euo pipefail

if [ "$#" -ne 1 ] || [ -z "${1#v}" ]; then
    echo "usage: bash scripts/release-notes.sh <version>" >&2
    exit 2
fi
version="${1#v}"
file="${CHANGELOG_FILE:-$(git rev-parse --show-toplevel)/CHANGELOG.md}"

# GitHub refuses longer release notes. Found here, it stops the release before anything is published.
MAX_CHARS=125000

# $(…) drops the blank lines at the end, awk those at the start. Every "## " ends a section, also a heading without
# brackets. The compare links of the versions ("[1.0.0]: https://…"), often the end of the file, are not notes.
# An entry is a line that is neither blank nor a heading.
status=0
notes="$(awk -v heading="## [${version}]" '
    index($0, "## ") == 1 { inside = (index($0, heading) == 1); sections += inside; next }
    !inside || /^\[(Unreleased|v?[0-9]+\.[0-9]+\.[0-9]+[^]]*)\]:/ { next }
    started || /[^[:space:]]/ { started = 1; print (/[^[:space:]]/ ? $0 : "") }
    /[^[:space:]]/ && !/^#/ { entries++ }
    END { exit (sections > 1 ? 3 : started && !entries ? 4 : 0) }
' "$file")" || status=$?

case "$status" in
    0) ;;
    3) echo "release-notes: more than one CHANGELOG section for ${version}" >&2; exit 1 ;;
    4) echo "release-notes: the CHANGELOG section for ${version} has headings but no entry" >&2; exit 1 ;;
    *) exit "$status" ;;
esac
if [ -z "$notes" ]; then
    echo "release-notes: no CHANGELOG section for ${version}" >&2
    exit 1
fi
if [ "${#notes}" -gt "$MAX_CHARS" ]; then
    echo "release-notes: the section for ${version} has ${#notes} characters, GitHub takes at most ${MAX_CHARS}: shorten it" >&2
    exit 1
fi
printf '%s\n' "$notes"
