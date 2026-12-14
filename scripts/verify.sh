#!/usr/bin/env bash
# Per-task verification (AGENTS.md §8): the full quality checks in scripts/check.sh. On success it records a hash of the exact
# files it built (every non-ignored file in the working tree, committed or not) in the repository's
# shared git dir, so the pre-merge hook (scripts/pre-merge.sh) can skip building the same code again.
# Extra arguments are appended to VERIFY_CMD.
set -u
cd "$(git rev-parse --show-toplevel)" || exit 1

# The stack's full quality-check command. Keep it identical in scripts/pre-merge.sh.
VERIFY_CMD="bash scripts/check.sh"

worktree_tree() {
    local idx
    idx="$(git rev-parse --git-path verify.index)"
    rm -f "$idx"
    # Start from HEAD's index so tracked files keep the commit's file modes. Without this, a
    # checkout with core.fileMode=false (Windows) records 100644 for executable scripts, the tree
    # never matches HEAD^{tree} and pre-merge rebuilds every merge.
    GIT_INDEX_FILE="$idx" git read-tree HEAD &&
        GIT_INDEX_FILE="$idx" git add -A >/dev/null 2>&1 && GIT_INDEX_FILE="$idx" git write-tree
    local status=$?
    rm -f "$idx"
    return $status
}

before="$(worktree_tree)" || { echo "verify: could not hash the working tree" >&2; exit 1; }

# shellcheck disable=SC2086
eval "$VERIFY_CMD" "$@"
status=$?
if [ "$status" -ne 0 ]; then
    echo "verify: FAILED (exit $status) — nothing recorded" >&2
    exit "$status"
fi

after="$(worktree_tree)" || exit 1
if [ "$before" != "$after" ]; then
    echo "verify: passed, but files changed while it ran — not recorded (run it again)" >&2
    exit 0
fi

store="$(git rev-parse --git-common-dir)/verified-trees"
{ [ -f "$store" ] && tail -n 19 "$store"; echo "$after"; } > "$store.tmp" && mv "$store.tmp" "$store"
echo "verify: passed — recorded tree $after (pre-merge will skip an identical build)"
