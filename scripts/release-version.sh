#!/usr/bin/env bash
# Checks a release tag and prints what the release workflow needs to know about it, as name=value lines:
#   version     the tag without its v
#   prerelease  true for a tag like v1.0.0-rc.1
# Usage: bash scripts/release-version.sh <tag>
set -euo pipefail

number='(0|[1-9][0-9]*)'
full="^v${number}\\.${number}\\.${number}\$"
candidate="^v${number}\\.${number}\\.${number}-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*\$"

tag="${1:-}"
prerelease=false
if [[ "$tag" =~ $candidate ]]; then
    prerelease=true
elif ! [[ "$tag" =~ $full ]]; then
    echo "release-version: '${tag}' is not a release tag like v1.2.3 or v1.2.3-rc.1" >&2
    exit 1
fi

printf 'version=%s\nprerelease=%s\n' "${tag#v}" "$prerelease"
