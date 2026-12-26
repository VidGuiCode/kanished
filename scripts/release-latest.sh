#!/usr/bin/env bash
# Prints the tag that "latest" belongs to at this moment: the highest full release that is published. It does not
# matter which release asks, so a late or repeated run of an old release cannot move "latest" back.
# Usage: bash scripts/release-latest.sh <tag>   (GITHUB_REPOSITORY and GH_TOKEN for gh)
# <tag> is the release that was just published. Without it the list is out of date, and that is an error.
set -euo pipefail

tag="${1:?usage: bash scripts/release-latest.sh <tag>}"
releases="$(gh api --paginate "repos/${GITHUB_REPOSITORY:?}/releases?per_page=100" --jq '.[] | "\(.tag_name) \(.draft) \(.prerelease)"')"
full="$(sed -nE 's/^(v[0-9]+\.[0-9]+\.[0-9]+) false false$/\1/p' <<<"$releases")"
if ! grep -Fqx -- "$tag" <<<"$full"; then
    echo "release-latest: ${tag} is not in the list of published full releases yet: run this job again" >&2
    exit 1
fi
sort -V <<<"$full" | tail -n 1
