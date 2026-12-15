#!/usr/bin/env bash
# Self-test for tools/git (branch_policy, cleanup_merged, sync_main_test). Local bare repos
# only, gh stubbed; exits non-zero on any failure.
set -u
export BLZ_ASSUME_BCDEV=0   # the hooks stand down when bc-dev is enabled
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLS="$(cd "$HERE/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
FAIL=0
ok()  { echo "ok   $1"; }
bad() { echo "FAIL $1"; FAIL=1; }
check() { if printf '%s' "$2" | grep -qE -- "$3"; then ok "$1"; else bad "$1 :: ${2:0:400}"; fi; }
empty() { if [ -z "$2" ]; then ok "$1"; else bad "$1 :: ${2:0:300}"; fi; }

# gh stub: never touches the network; answers from GH_STUB_* variables. pr view / pr list fail
# like the real gh on a literal $VAR argument, and without -R outside a folder marked .ghrepo.
mkdir -p "$T/bin"
cat > "$T/bin/gh" <<'STUB'
#!/usr/bin/env bash
[ -n "${GH_STUB_LOG:-}" ] && echo "gh $* @ $PWD" >> "$GH_STUB_LOG"
need_repo() {
  local a prev="" d="$PWD"
  for a in "$@"; do
    case "$a" in *'$'*) exit 1 ;; esac
    case "$prev" in -R|--repo) return 0 ;; esac
    case "$a" in *github.com/*/pull/*) return 0 ;; esac
    prev="$a"
  done
  while [ -n "$d" ] && [ "$d" != / ] && [ "$d" != . ]; do [ -f "$d/.ghrepo" ] && return 0; d="$(dirname "$d")"; done
  exit 1
}
case "$*" in
  *properties/values*) printf '%s\n' "${GH_STUB_PROP:-}" ;;
  "api user"*) { [ "${GH_STUB_LOGIN_FAIL:-}" = 1 ] || [ -z "${GH_STUB_LOGIN:-}" ]; } && exit 1; printf '%s\n' "$GH_STUB_LOGIN" ;;
  *"pr view"*) need_repo "$@"; [ -n "${GH_STUB_PR_VIEW:-}" ] || exit 1; printf '%b\n' "$GH_STUB_PR_VIEW" ;;
  *"pr list"*--head*open*)
    need_repo "$@"
    if [ -n "${GH_STUB_OPEN_PR:-}" ]; then
      case "$*" in
        *number,title,author*) printf '%s\t%s\n' "$GH_STUB_OPEN_PR" "$(printf '%b' "${GH_STUB_PR_VIEW:-}" | cut -f2-)" ;;
        *) printf '%s\n' "$GH_STUB_OPEN_PR" ;;
      esac
    fi ;;
  *"pr list"*merged*headRefOid*) printf '%s\n' "${GH_STUB_MERGED_HEAD:-}" ;;
  *"pr list"*merged*) printf '%s\n' "${GH_STUB_MERGED_NUM:-}" ;;
  *"pr list"*open*) need_repo "$@"; [ -n "${GH_STUB_OPEN_LIST:-}" ] && printf '%b\n' "$GH_STUB_OPEN_LIST" ;;
  *) : ;;
esac
exit 0
STUB
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH" BLZ_GIT_POLICY_CACHE="$T/cache" HOME="$T/home"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export GIT_CONFIG_GLOBAL="$T/gitconfig"
git config --global init.defaultBranch main; git config --global core.autocrlf false

# mk <name>: a clone whose origin is a local bare repo reachable as github.com/DSC-Group-Srl/<name>,
# with main and test pushed and identical.
mk() {
  git init -q --bare "$T/$1.git"
  git config --global url."$T/$1.git".insteadOf "https://github.com/DSC-Group-Srl/$1.git"
  git clone -q "https://github.com/DSC-Group-Srl/$1.git" "$T/$1" 2>/dev/null
  ( cd "$T/$1" && echo a > a && git add a && git commit -qm a \
    && git push -q origin main && git push -q origin main:test && git branch -q test origin/test )
}

# --- branch_policy ---------------------------------------------------------------------
mk p; cd "$T/p"
o="$(GH_STUB_PROP=true bash "$HERE/branch_policy.sh")";    check "policy: protected" "$o" 'protection ON.*cleanup_merged'
o="$(GH_STUB_PROP=false bash "$HERE/branch_policy.sh")";   check "policy: unprotected" "$o" 'protection OFF.*sync_main_test'
o="$(GH_STUB_PROP=absent bash "$HERE/branch_policy.sh")";  check "policy: unset = org default false" "$o" 'protection OFF'
o="$(GH_STUB_PROP=garbage bash "$HERE/branch_policy.sh")"; check "policy: gh fails -> cached mode" "$o" 'OFF.*cached'
rm -rf "$T/cache"
o="$(GH_STUB_PROP=garbage bash "$HERE/branch_policy.sh")"; check "policy: unknown" "$o" 'could not read'
check "policy: ask before branching" "$o" 'Never create a git branch without asking'
git switch -q -c feature/x
o="$(GH_STUB_PROP=true GH_STUB_MERGED_NUM=42 bash "$HERE/branch_policy.sh")"
check "policy: merged PR reported" "$o" 'PR #42 is merged'
if printf '%s' "$o" | python -c 'import json,sys; json.load(sys.stdin)' 2>/dev/null; then ok "policy: valid JSON"; else bad "policy: invalid JSON"; fi
o="$(cd "$T" && bash "$HERE/branch_policy.sh")"; empty "policy: silent outside git" "$o"

# --- cleanup_merged ----------------------------------------------------------------------
mk c; cd "$T/c"
git switch -q -c merged; echo m > m; git add m; git commit -qm m
git switch -q main; git merge -q --ff-only merged; git push -q origin main
git switch -q -c squashed; echo s > s; git add s; git commit -qm s; sq="$(git rev-parse HEAD)"
git switch -q main; git switch -q -c wip; echo w > w; git add w; git commit -qm w
git switch -q squashed
o="$(bash "$HERE/cleanup_merged.sh" 2>&1)"
check "cleanup: merged branch deleted" "$o" 'deleted: merged'
check "cleanup: no gh proof -> kept" "$o" 'kept: squashed \(not merged\)'
check "cleanup: unmerged kept" "$o" 'kept: wip'
[ "$(git branch --show-current)" = squashed ] && ok "cleanup: stays on unmerged branch" || bad "cleanup: switched away from unmerged branch"
o="$(GH_STUB_MERGED_HEAD="$sq" bash "$HERE/cleanup_merged.sh" 2>&1)"
check "cleanup: squash-merged (same tip) deleted" "$o" 'deleted: squashed'
check "cleanup: switched back to main" "$o" 'switched: squashed -> main'
[ "$(git branch --show-current)" = main ] && ok "cleanup: on main" || bad "cleanup: not on main"
git branch --list test | grep -q test && ok "cleanup: test untouched" || bad "cleanup: test deleted"
git switch -q wip; echo x >> w; git commit -qam x
o="$(GH_STUB_MERGED_HEAD="$sq" bash "$HERE/cleanup_merged.sh" 2>&1)"
check "cleanup: local commits after merged PR kept" "$o" 'kept: wip \(PR merged, but local commits after it\)'

# --- sync_main_test ----------------------------------------------------------------------
mk s; cd "$T/s"
git remote set-url origin "https://github.com/DSC-Group-Srl/s.git"
echo b > b; git add b; git commit -qm b
o="$(bash "$HERE/sync_main_test.sh" 2>&1)"; rc=$?
check "sync: aligned" "$o" 'aligned: origin/main = origin/test'; [ $rc -eq 0 ] || bad "sync: rc $rc"
git switch -q test; echo t > t; git add t; git commit -qm t; git push -q origin test; git switch -q main
echo c > c; git add c; git commit -qm c
o="$(bash "$HERE/sync_main_test.sh" 2>&1)"; rc=$?
check "sync: proposes one plain fix" "$o" "^Proposed fix: test has 1 commit\(s\) that main doesn't; I'll merge them into main and push both"
[ $rc -eq 3 ] && ok "sync: rc 3" || bad "sync: rc $rc (want 3)"
o="$(GH_STUB_PROP=false bash "$HERE/branch_policy.sh")"
check "policy: drift reported at session start" "$o" 'main and test are out of sync'
o="$(bash "$HERE/sync_main_test.sh" --fix 2>&1)"; rc=$?
check "sync --fix: merged" "$o" 'merged: test into main'; check "sync --fix: aligned" "$o" 'aligned: origin'
[ $rc -eq 0 ] && ok "sync --fix: rc 0" || bad "sync --fix: rc $rc"
git switch -q test; git pull -q --ff-only origin test; echo T > c; git add c; git commit -qm ct; git push -q origin test
git switch -q main; echo M > c; git add c; git commit -qm cm
o="$(bash "$HERE/sync_main_test.sh" --fix 2>&1)"; rc=$?
check "sync --fix: conflict reported, nothing changed" "$o" 'conflicts in: c'
[ $rc -eq 6 ] && ok "sync --fix: rc 6" || bad "sync --fix: rc $rc (want 6)"
[ -z "$(git status --porcelain --untracked-files=no)" ] && ok "sync --fix: tree clean after abort" || bad "sync --fix: tree dirty"
git switch -q -c feat; o="$(bash "$HERE/sync_main_test.sh" 2>&1)"
check "sync: refuses a feature branch" "$o" "stop: on 'feat'"

cd "$T"
g() { printf '%s' "$1" | BLZ_METRICS_ALIVE_DISABLE=1 BLZ_READ_GUARD_DISABLE=1 BLZ_MAIN_THREAD_GUARD_DISABLE=1 bash "$TOOLS/hooks/pretooluse.sh"; }

# --- merge guard, through the real PreToolUse dispatcher ---------------------------------
touch "$T/.ghrepo"
export BLZ_MERGE_GUARD_ME=massimo TMPDIR="$T/tmp"
mkdir -p "$TMPDIR"
OTHER='81\thaknho\tfix(0061): pack tab'
OWN='82\tmassimo\tfeat: systemId'
export GH_STUB_PR_VIEW="$OTHER"
o="$(g '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 81 --squash --delete-branch"}}')"
check "merge: someone else's PR asks" "$o" '"ask".*#81.*haknho.*not by you \(massimo\)'
o="$(g '{"tool_name":"PowerShell","tool_input":{"command":"gh pr merge 82 --squash; gh pr merge 81 -R DSC-Group-Srl/dscgroup-base --subject \"a b\" --merge"}}')"
check "merge: chained second merge asks" "$o" '"ask".*haknho'
o="$(g '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 81 -R owner/repo --squash"}}')"
check "merge: colleague PR with -R asks (#81 incident)" "$o" '"ask".*STOP.*#81.*haknho'
o="$(g '{"tool_name":"Bash","tool_input":{"command":"gh api -X PUT repos/DSC-Group-Srl/dscgroup-base/pulls/81/merge"}}')"
check "merge: gh api merge asks" "$o" '"ask".*haknho'
export GH_STUB_OPEN_PR=81
o="$(g '{"tool_name":"Bash","tool_input":{"command":"git fetch && git merge origin/fix/0061-excel --no-edit"}}')"
check "merge: git merge of an open PR branch asks" "$o" '"ask".*git merge fix/0061-excel'
o="$(g '{"tool_name":"Bash","tool_input":{"command":"git merge origin/main"}}')"
empty "merge: git merge main silent" "$o"
export GH_STUB_PR_VIEW="$OWN"
o="$(g '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 82 --squash"}}')"
empty "merge: own PR silent" "$o"
export GH_STUB_PR_VIEW=''
o="$(g '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 99"}}')"
check "merge: unreadable PR asks" "$o" '"ask".*could not read'
o="$(g '{"tool_name":"Bash","tool_input":{"command":"gh pr list --state open"}}')"
empty "merge: other gh commands silent" "$o"
o="$(printf '%s' '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 81"}}' | BLZ_MERGE_GUARD_DISABLE=1 BLZ_METRICS_ALIVE_DISABLE=1 BLZ_READ_GUARD_DISABLE=1 bash "$TOOLS/hooks/pretooluse.sh")"
empty "merge: kill switch" "$o"
unset GH_STUB_OPEN_PR

# One case per cause found in the transcripts (B3b), each silent on the user's own PR.
mg() { printf '%s' "$1" | bash "$HERE/merge_guard.sh"; }
mkdir -p "$T/session" "$T/repos/a b/reader" "$T/repos/translator" "$T/nope-parent"
touch "$T/repos/a b/reader/.ghrepo" "$T/repos/translator/.ghrepo"
S="$T/session"; RD="$T/repos/a b/reader"; WIN="$RD"; UNX="$RD"
if command -v cygpath >/dev/null 2>&1; then
  WIN="$(cygpath -m "$T/repos/translator")"
  UNX="$(cygpath -m "$RD")"; UNX="/$(printf '%s' "${UNX:0:1}" | tr '[:upper:]' '[:lower:]')${UNX:2}"
fi
export GH_STUB_PR_VIEW="$OWN" GH_STUB_LOG="$T/gh.log"
j() { printf '{"tool_name":"%s","cwd":"%s","tool_input":{"command":"%s"}}' "${3:-Bash}" "${2:-$S}" "$1"; }
o="$(mg "$(j 'M=acme/marketplace; gh pr merge 144 -R $M --squash 2>&1 | tail -3')")"
empty "merge: variable repo (M=o/r; -R \$M) silent" "$o"
o="$(mg "$(j 'o=acme; r=shop-base; gh pr merge 6 -R $o/$r --merge --admin --delete-branch && sleep 15')")"
empty "merge: two variables (-R \$o/\$r) silent" "$o"
o="$(mg "$(j 'export R=acme/crm; gh pr merge 2 -R ${R} --merge')")"
empty "merge: export + \${R} silent" "$o"
: > "$GH_STUB_LOG"
o="$(mg "$(j 'M=acme/marketplace; for n in 116 117 118; do gh pr merge $n -R $M --merge 2>&1 | tail -1; done')")"
empty "merge: for-loop values silent" "$o"
[ "$(grep -c 'pr view 11[678] -R acme/marketplace' "$GH_STUB_LOG")" = 3 ] && ok "merge: each loop value looked up" || bad "merge: loop lookups :: $(cat "$GH_STUB_LOG")"
o="$(mg "$(j 'for r in \"plugin-al 18\" \"plugin-net 17\"; do set -- $r; echo \"== $1 #$2\"; gh pr merge $2 --repo acme/$1 --squash; done')")"
empty "merge: for + set -- (\$1/\$2) silent" "$o"
o="$(mg "$(j 'for x in med-a:6 med-b:7; do r=${x%%:*}; n=${x##*:}; gh pr merge $n -R acme/$r --merge 2>&1 || gh pr merge $n -R acme/$r --squash; done')")"
empty "merge: for + \${x%%:*} trims silent" "$o"
o="$(mg "$(j '$M = \"acme/marketplace\"; gh pr merge 5 -R $M' "$S" PowerShell)")"
empty "merge: PowerShell \$M = ... silent" "$o"
: > "$GH_STUB_LOG"
o="$(mg "$(j "cd \\\"$RD\\\" && gh pr merge 9 --merge --delete-branch 2>&1 | tail -3")")"
empty "merge: cd \"<dir with spaces>\" && gh pr merge silent" "$o"
grep -q "pr view 9 .*@ $RD\$" "$GH_STUB_LOG" && ok "merge: lookup ran in the cd target" || bad "merge: lookup dir :: $(cat "$GH_STUB_LOG")"
o="$(mg "$(j "cd \\\"$WIN\\\"; gh pr merge 35 --merge 2>&1 | tail -3")")"
empty "merge: cd C:/... form silent" "$o"
o="$(mg "$(j "cd \\\"$UNX\\\" && gh pr merge 57 --merge && sleep 20")")"
empty "merge: cd /c/... form silent" "$o"
o="$(mg "$(j "cd \\\"$T/nope\\\" && gh pr merge 57 --merge")")"
check "merge: cd to an unknown folder, no -R asks" "$o" '"ask".*could not read'
export GH_STUB_OPEN_PR=81
o="$(mg "$(j "git -C \\\"$RD\\\" merge origin/feat/x --no-edit")")"
empty "merge: git -C <dir> merge of own PR branch silent" "$o"
GH_STUB_PR_VIEW="$OTHER" o="$(mg "$(j "git -C \\\"$RD\\\" merge origin/feat/x --no-edit")")"
check "merge: git -C <dir> merge of a colleague's PR branch asks" "$o" '"ask".*git merge feat/x.*haknho'
unset GH_STUB_OPEN_PR
export GH_STUB_PR_VIEW="$OTHER"
: > "$GH_STUB_LOG"
o="$(mg "$(j "gh pr create --title x --body \\\"\$(cat <<'EOF'\\nplease gh pr merge 5 after review\\nEOF\\n)\\\" --base main")")"
empty "merge: heredoc PR body mentioning gh pr merge 5 silent" "$o"
o="$(mg "$(j "git commit -q -F - <<'EOF'\\nfix: git pull origin feat/x, then gh pr merge 81\\nEOF\\ngit push -q")")"
empty "merge: heredoc commit message silent" "$o"
o="$(mg "$(j "python - <<'EOF'\\nimport subprocess\\nprint('gh pr merge 81 -R a/b')\\nEOF")")"
empty "merge: python heredoc silent" "$o"
o="$(mg "$(j 'git commit -m \"then gh pr merge 81 --squash\" && git push')")"
empty "merge: quoted commit message silent" "$o"
[ -s "$GH_STUB_LOG" ] && bad "merge: no gh call for non-merges :: $(cat "$GH_STUB_LOG")" || ok "merge: no gh call for non-merges"
o="$(mg "$(j "bash <<'EOF'\\ngh pr merge 81 -R a/b\\nEOF")")"
check "merge: heredoc fed to bash still checked" "$o" '"ask".*haknho'
o="$(mg "$(j 'bash -c \"gh pr merge 81 -R a/b --squash\"')")"
check "merge: bash -c string still checked" "$o" '"ask".*haknho'
o="$(mg "$(j 'x=$(gh pr merge 81 -R a/b --squash)')")"
check "merge: merge inside \$(...) still checked" "$o" '"ask".*haknho'

# Selector known only at run time, repo known: list the open PRs.
export GH_STUB_OPEN_LIST='3\tmassimo\n4\tMassimo'
o="$(mg "$(j 'url=$(gh pr create -R acme/med-a --base main --head b --title t --body b); gh pr merge $url --merge --delete-branch')")"
empty "merge: \$(gh pr create) url, all open PRs own, silent" "$o"
o="$(mg "$(j 'gh pr list -R acme/x --json number -q .[].number | xargs -n1 gh pr merge -R acme/x --squash')")"
empty "merge: xargs selector, all open PRs own, silent" "$o"
GH_STUB_OPEN_LIST='3\tmassimo\n4\thaknho' o="$(mg "$(j 'n=$(cat n.txt); gh pr merge $n -R acme/x --squash')")"
check "merge: unresolved selector, a colleague's open PR asks" "$o" '"ask".*STOP.*#4 by haknho'
o="$(mg "$(j 'gh pr merge $n -R $NOPE --squash')")"
check "merge: unresolved selector and repo asks" "$o" '"ask".*could not read'
unset GH_STUB_OPEN_LIST

# Login: looked up only after a merge is parsed, cached 24 h, cache used when gh fails.
unset BLZ_MERGE_GUARD_ME
export GH_STUB_PR_VIEW="$OWN" GH_STUB_LOGIN=massimo
rm -f "$TMPDIR/blz-gh-login"; : > "$GH_STUB_LOG"
o="$(mg "$(j 'git commit -m x && git push')")"
grep -q 'api user' "$GH_STUB_LOG" && bad "merge: login looked up without a merge" || ok "merge: no login lookup without a merge"
o="$(mg "$(j 'gh pr merge 82 -R acme/x')")"
empty "merge: login from gh, own PR silent" "$o"
grep -q '^massimo' "$TMPDIR/blz-gh-login" 2>/dev/null && ok "merge: login cached" || bad "merge: login not cached"
: > "$GH_STUB_LOG"
o="$(GH_STUB_LOGIN_FAIL=1 mg "$(j 'gh pr merge 82 -R acme/x')")"
empty "merge: fresh cache, no gh api user" "$o"
grep -q 'api user' "$GH_STUB_LOG" && bad "merge: cache ignored" || ok "merge: fresh cache used without lookup"
printf 'massimo\t1\n' > "$TMPDIR/blz-gh-login"
o="$(GH_STUB_LOGIN_FAIL=1 mg "$(j 'gh pr merge 82 -R acme/x')")"
empty "merge: failed lookup falls back to the cache" "$o"
rm -f "$TMPDIR/blz-gh-login"
o="$(GH_STUB_LOGIN_FAIL=1 mg "$(j 'gh pr merge 82 -R acme/x')")"
check "merge: no login and no cache asks" "$o" '"ask".*Could not read your GitHub login'
export BLZ_MERGE_GUARD_ME=massimo

# Telemetry: one event per parsed merge, none otherwise.
cat > "$T/hook_event.sh" <<'LIB'
hook_event() { printf '%s\n' "$*" >> "$HOOK_EVENTS"; }
LIB
export BLZ_HOOK_EVENT_LIB="$T/hook_event.sh" HOOK_EVENTS="$T/events"
: > "$HOOK_EVENTS"
mg "$(j 'gh pr merge 82 -R acme/x')" >/dev/null
GH_STUB_PR_VIEW="$OTHER" mg "$(j 'gh pr merge 81 -R acme/x')" >/dev/null
GH_STUB_PR_VIEW='' mg "$(j 'gh pr merge 80 -R acme/x')" >/dev/null
GH_STUB_OPEN_LIST='3\tmassimo' mg "$(j 'gh pr merge $n -R acme/x')" >/dev/null
mg "$(j 'git commit -m \"gh pr merge 5\"')" >/dev/null
ev="$(tr '\n' '|' < "$HOOK_EVENTS")"
check "merge: telemetry events" "$ev" '^merge-guard allow own 24\|merge-guard ask other 24\|merge-guard ask unreadable 24\|merge-guard allow unresolved-own 24\|$'
unset BLZ_HOOK_EVENT_LIB HOOK_EVENTS

# Replay of every real false prompt (anonymized): with every PR the user's, no ask.
export GH_STUB_PR_VIEW='1\tmassimo\tx' GH_STUB_OPEN_LIST='1\tmassimo'
RW="$T/replay"; RU="$RW"
mkdir -p "$RW"
command -v cygpath >/dev/null 2>&1 && RW="$(cygpath -m "$RU")"
grep -oE '@ROOT[WU]@[^"\\]*' "$HERE/merge_guard_replay.jsonl" | sed 's/^@ROOT[WU]@//' | sort -u \
  | while IFS= read -r p; do mkdir -p "$RU$p" && touch "$RU$p/.ghrepo"; done
rm -f "$RU/home/.ghrepo"
asks=0; total=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  line="${line//@ROOTW@/$RW}"; line="${line//@ROOTU@/$RU}"
  o="$(mg "$line" 2>&1)"
  total=$((total+1))
  case "$o" in *'"ask"'*) asks=$((asks+1)); echo "     replay $total asks: ${o:0:200}" ;; esac
done < "$HERE/merge_guard_replay.jsonl"
[ "$total" -ge 55 ] && [ "$asks" -eq 0 ] && ok "merge: replay of $total real prompts, 0 asks" || bad "merge: replay $asks asks out of $total"
unset BLZ_MERGE_GUARD_ME GH_STUB_PR_VIEW GH_STUB_OPEN_PR GH_STUB_LOG GH_STUB_LOGIN
[ "$FAIL" -eq 0 ] && echo "ALL OK" || echo "FAILURES"
exit "$FAIL"
