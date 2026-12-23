#!/usr/bin/env bash
# Prints `docs-only=true` when the checked-out pull request changes nothing but Markdown under `docs/` and the root
# `README.md`, so the e2e job can skip its suite. Anything else, or any doubt, prints `docs-only=false`. The reason goes
# to stderr.
#
# HEAD is the pull request's merge commit: its first parent is the base branch, its second the pull request. The diff is
# the pull request's own, from where it left the base branch. The merge's diff against the base branch would leave out a
# change that both made.
# To try it on a local branch: `git checkout --detach main && git merge --no-ff <branch>`, then
# `GITHUB_EVENT_NAME=pull_request bash .github/scripts/docs-only.sh`.
set -uo pipefail

decide() {
	echo "$2" >&2
	echo "docs-only=$1"
	exit 0
}

[ "${GITHUB_EVENT_NAME:-}" = pull_request ] || decide false "e2e runs: this is not a pull request."

# Finding where the pull request left the base branch takes the whole history (`fetch-depth: 0`).
[ "$(git rev-parse --is-shallow-repository)" = false ] ||
	decide false "e2e runs: there is no full history here, so the pull request's diff is unknown."
git rev-parse --quiet --verify 'HEAD^2^{commit}' >/dev/null ||
	decide false "e2e runs: HEAD is not a merge commit, so the pull request's diff is unknown."
base=$(git merge-base --all 'HEAD^1' 'HEAD^2') ||
	decide false "e2e runs: the pull request shares no history with its base branch."
[[ $base != *$'\n'* ]] ||
	decide false "e2e runs: the pull request has more than one merge base, so its diff is ambiguous."

# A file, not a pipe, so that a diff that fails partway isn't taken for the whole list. Without rename detection a rename
# lists both its paths.
list=$(mktemp) || decide false "e2e runs: no temporary file for the diff."
trap 'rm -f "$list"' EXIT
git diff --name-only --no-renames -z "$base" 'HEAD^2' >"$list" ||
	decide false "e2e runs: git could not list the changed files."

count=0
while IFS= read -r -d '' path; do
	case $path in
	README.md | docs/*.md) count=$((count + 1)) ;;
	# Quoted (%q): a newline in a file name must not start a line the runner reads as a command.
	*) decide false "e2e runs: $(printf %q "$path") is not Markdown under docs/ or the root README.md." ;;
	esac
done <"$list"

[ "$count" -gt 0 ] || decide false "e2e runs: the diff lists no files."
decide true "e2e is skipped: only Markdown under docs/ or the root README.md changed ($count files)."
