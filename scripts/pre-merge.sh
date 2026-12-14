#!/usr/bin/env bash
# The `pre-merge` hook of .config/wt.toml (or run by hand before a plain-git merge): the quality checks in
# scripts/check.sh must pass before a branch lands on main. Skipped when scripts/verify.sh already passed on a tree that
# differs from the commit being merged only in Markdown files. Any other difference runs the build.
# Force the build: FORCE_PRE_MERGE=1
set -u
cd "$(git rev-parse --show-toplevel)" || exit 1

VERIFY_CMD="bash scripts/check.sh"

head_tree="$(git rev-parse 'HEAD^{tree}')" || exit 1
store="$(git rev-parse --git-common-dir)/verified-trees"

if [ "${FORCE_PRE_MERGE:-0}" != "1" ] && [ -f "$store" ]; then
    for tree in $(tac "$store"); do
        git cat-file -e "$tree" 2>/dev/null || continue
        changed="$(git diff --name-only "$tree" "$head_tree")" || continue
        if ! printf '%s\n' "$changed" | grep -v '^$' | grep -qv '\.md$'; then
            echo "pre-merge: skipped the build — scripts/verify.sh passed on tree $tree;"
            echo "pre-merge: the merge differs from it only in Markdown:"
            printf '%s\n' "$changed" | grep -v '^$' | sed 's/^/  /'
            exit 0
        fi
    done
fi

# Output goes to a log file, never to the hook's pipe: a build daemon started here can inherit the
# pipe and make the merge tool wait forever. The last 40 lines are printed.
mkdir -p build
log="build/pre-merge-$$.log"
eval "$VERIFY_CMD" </dev/null >"$log" 2>&1
status=$?
tail -n 40 "$log"
exit "$status"
