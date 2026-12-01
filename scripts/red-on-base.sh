#!/bin/sh
# Red on base: a change to the source brings a test that fails on the code before the change.
# The tests the change adds (test("..."), it("...")) run on BASE with the change's test files copied over;
# at least one must fail there. That they pass on the change itself is the job of the normal check.
# No source changed (docs, tests, scripts): passes. A change that needs no test says why in a commit
# message line "No-test: <reason>", or carries the PR label no-test (NO_TEST=1).
# usage: scripts/red-on-base.sh BASE [HEAD]      (needs npm ci done in this checkout)
set -eu
cd "$(dirname "$0")/.."
# Source paths of this repository, and the folder whose tests run with node --test instead of vitest.
src="src/* bin/*"
node_test_dir=none
base=$1
head=${2:-HEAD}
# shellcheck disable=SC2086
code=$(git diff --name-only --diff-filter=AMR "$base" "$head" -- $src ':!*.test.ts')
if [ -z "$code" ]; then echo "red-on-base: no source changed"; exit 0; fi
waiver=$(git log --format=%B "$base..$head" | grep -m1 '^No-test: ' || true)
if [ -n "$waiver" ] || [ "${NO_TEST:-}" = 1 ]; then echo "red-on-base: waived (${waiver:-label no-test})"; exit 0; fi
# "file<TAB>regex" for every test the change adds
new=$(git diff -U0 "$base" "$head" -- '*.test.ts' | perl -ne '
  if (/^\+\+\+ b\/(.*)/) { $f = $1; next }
  if (/^\+\s*(?:test|it)(?:\.only)?\(\s*(["\x27`])(.+?)\1/) { ($n = $2) =~ s/([.*+?^\${}()|\[\]\\\/])/\\$1/g; print "$f\t$n\n" }')
if [ -z "$new" ]; then
  echo "red-on-base: source changed but no test was added:"
  echo "$code" | sed 's/^/  /'
  echo "add a test that fails before the change, or a commit message line 'No-test: <reason>'"
  exit 1
fi
wt=$(mktemp -d)
trap 'git worktree remove --force "$wt" >/dev/null 2>&1 || true; rm -rf "$wt"' EXIT
git worktree add -q --detach "$wt" "$base"
for m in node_modules "$node_test_dir/node_modules"; do [ -d "$m" ] && ln -s "$PWD/$m" "$wt/$m"; done
for f in $(git diff --name-only --diff-filter=AMR "$base" "$head" -- '*.test.ts'); do
  mkdir -p "$wt/$(dirname "$f")"
  git show "$head:$f" >"$wt/$f"
done
red=0
for file in $(printf '%s\n' "$new" | cut -f1 | sort -u); do
  pattern=$(printf '%s\n' "$new" | awk -F '\t' -v f="$file" '$1 == f { print $2 }' | paste -sd'|' -)
  case $file in
  "$node_test_dir"/*)
    rel=${file#"$node_test_dir"/}
    (cd "$wt/$node_test_dir" && NO_COLOR=1 FORCE_COLOR=0 node --disable-warning=ExperimentalWarning --test --test-name-pattern="$pattern" "$rel") >"$wt/red.log" 2>&1 && r=0 || r=1
    failed=$(sed -n 's/^ℹ fail \([0-9]*\)/\1/p' "$wt/red.log" | tail -1) ;;
  *)
    (cd "$wt" && NO_COLOR=1 FORCE_COLOR=0 npx vitest run "$file" -t "$pattern") >"$wt/red.log" 2>&1 && r=0 || r=1
    failed=$(sed -n 's/.*Tests  *\([0-9]*\) failed.*/\1/p' "$wt/red.log" | tail -1) ;;
  esac
  if [ $r = 0 ]; then
    echo "green    $file: the added tests pass on $base"
  elif [ "${failed:-0}" -gt 0 ]; then
    echo "red      $file: $failed failing"; red=1
  else
    echo "red      $file: does not load on $base (the test uses what the change adds)"; red=1
  fi
done
if [ $red = 1 ]; then echo "red-on-base: ok"; exit 0; fi
echo "red-on-base: every added test passes on the code before the change, so none shows what the change fixes"
exit 1
