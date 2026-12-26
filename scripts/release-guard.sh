#!/usr/bin/env bash
# Stops a release that must not happen. The release workflow runs it first, right before it pushes the image and
# right before it makes the GitHub release:
#   - the commit that is checked out must be on main of origin (needs the full history),
#   - the tag on origin must still point to this commit,
#   - the version must not have a published release: what people downloaded never changes.
# Usage: bash scripts/release-guard.sh <tag>   (GITHUB_REPOSITORY and GH_TOKEN for gh)
set -euo pipefail

tag="${1:?usage: bash scripts/release-guard.sh <tag>}"
head="$(git rev-parse HEAD)"

git fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main
if ! git merge-base --is-ancestor "$head" refs/remotes/origin/main; then
    echo "release-guard: ${tag} is on commit ${head}, which is not on main: push main first, or tag a commit of main" >&2
    exit 1
fi

# An annotated tag has two lines, the second one (^{}) names its commit.
refs="$(git ls-remote --tags origin "refs/tags/${tag}" "refs/tags/${tag}^{}")"
tagged="$(awk -v ref="refs/tags/${tag}" '$2 == ref || $2 == ref "^{}" { commit = $1 } END { print commit }' <<<"$refs")"
if [ "$tagged" != "$head" ]; then
    echo "release-guard: ${tag} on origin points to ${tagged:-nothing}, not to ${head}: the tag was moved or deleted" >&2
    exit 1
fi

# The whole list, so that a failed request is not taken for "no such release".
releases="$(gh api --paginate "repos/${GITHUB_REPOSITORY:?}/releases?per_page=100" --jq '.[] | "\(.tag_name) \(.draft)"')"
if grep -Fqx -- "${tag} false" <<<"$releases"; then
    echo "release-guard: ${tag} is already released: a published version never changes, release the next one" >&2
    exit 1
fi
echo "release-guard: ${tag} may be released from ${head}"
