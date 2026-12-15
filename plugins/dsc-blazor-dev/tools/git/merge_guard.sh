#!/usr/bin/env bash
#
# blazor-dev merge guard (ported from bc-dev) — PreToolUse on Bash|PowerShell, routed by tools/hooks/pretooluse.sh.
#
# Why: a developer asked Claude to push and publish their own work on dscgroup-base; Claude
# also merged a colleague's open PR (#81) on the way, with the developer's account. Nobody had
# asked for that. This guard makes the user see it before it happens.
#
# It looks for three ways to merge a pull request:
#   gh pr merge [<number>|<url>|<branch>] [-R owner/repo] ...
#   gh api [-X PUT] repos/<owner>/<repo>/pulls/<n>/merge
#   git merge <ref> / git pull <remote> <branch>   where <branch> is the head of an OPEN PR
# For each it asks GitHub who opened the PR and who is logged in to gh. Different person ->
# "ask": the user gets a permission prompt that names the PR and its author, also in auto mode.
# Same person -> silent. GitHub cannot be read -> "ask" too, saying the owner is unknown.
#
# How the command is read (only the "command" field, never the description):
#   - heredoc bodies (<<EOF, <<'EOF', <<-EOF, also inside $(cat <<'EOF' ... EOF)) and PowerShell
#     here-strings are dropped, unless the heredoc is fed to bash/sh/zsh; quoted strings are
#     single words, so a PR body or commit message that mentions "gh pr merge" is not a merge;
#   - NAME=value / export NAME=value / PowerShell $NAME = value earlier in the command are
#     expanded in the selector and -R/--repo (also ${x%%:*}-style trims, GH_REPO);
#     for-loops run once per listed value, `set -- $r` sets $1/$2;
#   - cd <dir> (quoted, /c/... or C:/...) and git -C <dir> are followed; the gh lookups run there;
#   - $(...), backticks, bash -c '...' and eval are read as commands too.
# A selector that is only known at run time ($(gh pr create ...), xargs) with a known repo: the
# repo's open PRs are listed; all opened by the user -> silent, otherwise ask naming the others.
# The lookups run in parallel (dispatcher timeout 15 s). The gh login is cached per machine for
# 24 h in ${TMPDIR:-/tmp}/blz-gh-login; a failed lookup falls back to the cache.
# Telemetry, only when a merge was parsed: hook_event merge-guard <ask|allow> <rule> <chars>
# from tools/metrics/hook_event.sh, rule = own | other | unreadable | nologin | unresolved-own.
#
# Kill switch: BLZ_MERGE_GUARD_DISABLE=1. Test hooks: BLZ_MERGE_GUARD_ME overrides the gh
# login, BLZ_HOOK_EVENT_LIB replaces tools/metrics/hook_event.sh.
# Self-test: tools/git/test_git.sh.
set -uo pipefail
export LC_ALL=C

[ "${BLZ_MERGE_GUARD_DISABLE:-}" = "1" ] && exit 0
ME_OVERRIDE="${BLZ_MERGE_GUARD_ME:-}"
LOGIN_CACHE="${TMPDIR:-/tmp}/blz-gh-login"
EVENT_LIB="${BLZ_HOOK_EVENT_LIB:-}"

IFS= read -r -d '' INPUT || true
case "$INPUT" in *gh*|*git*) ;; *) exit 0 ;; esac
case "$INPUT" in *merge*|*pull*) ;; *) exit 0 ;; esac

U=$'\002'
SQ=$'\003'
DQ=$'\004'
SEP=$'\005'
SUB=$'\006'
SPL=$'\007'
HNT=$'\010'

re='"command"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)"'
[[ $INPUT =~ $re ]] || exit 0
raw="${BASH_REMATCH[1]}"
B=$'\001'
cmd="${raw//\\\\/$B}"
cmd="${cmd//\\n/$'\n'}"
cmd="${cmd//\\r/}"
cmd="${cmd//\\t/$'\t'}"
cmd="${cmd//\\\"/\"}"
cmd="${cmd//\\\//\/}"
cmd="${cmd//\\u0026/&}"
cmd="${cmd//\\u003c/<}"
cmd="${cmd//\\u003e/>}"
cmd="${cmd//\\u0027/\'}"
cmd="${cmd//$B/\\}"

case "$cmd" in *gh*|*git*) ;; *) exit 0 ;; esac
case "$cmd" in *merge*|*pull*) ;; *) exit 0 ;; esac

PS=0
re='"tool_name"[[:space:]]*:[[:space:]]*"PowerShell"'
[[ $INPUT =~ $re ]] && PS=1

strip_heredocs() {
  local line out="" rest pre name t q1 q2 r
  local -a pend=()
  while IFS= read -r line || [ -n "$line" ]; do
    if [ ${#pend[@]} -gt 0 ]; then
      t="${line#"${line%%[!$' \t']*}"}"
      if [ "$PS" = 1 ]; then
        case "$t" in "'@"*|'"@'*) pend=(); out+="${t:1}"$'\n' ;; esac
        continue
      fi
      name="${pend[0]}"
      if [ "${t:0:${#name}}" = "$name" ]; then
        r="${t:${#name}}"
        case "$r" in ''|[\)\"\'\ \;\&\|]*)
          pend=("${pend[@]:1}")
          [ -n "$r" ] && out+="$r"$'\n'
          continue ;;
        esac
      fi
      continue
    fi
    out+="$line"$'\n'
    if [ "$PS" = 1 ]; then
      case "$line" in *"@'"|*'@"') pend=(x) ;; esac
      continue
    fi
    rest="$line"
    local -a found=()
    while [[ $rest =~ ^((.*[^\<])?)\<\<-?[[:space:]]*[\'\"]?([A-Za-z_][A-Za-z0-9_.-]*)[\'\"]?(.*)$ ]]; do
      pre="${BASH_REMATCH[1]}"
      name="${BASH_REMATCH[3]}"
      q1="${pre//[!\']/}"; q2="${pre//[!\"]/}"
      if [ $(( ${#q2} % 2 )) -eq 1 ] && [[ ${pre##*\"} == *'$('* ]]; then q2=""; fi
      if [ $(( ${#q1} % 2 )) -eq 0 ] && [ $(( ${#q2} % 2 )) -eq 0 ] \
        && ! [[ $pre =~ (^|[[:space:]\;\&\|\(/])(bash|sh|zsh)(\.exe)?([[:space:]]+-[A-Za-z]+)*[[:space:]]*$ ]]; then
        found=("$name" "${found[@]+"${found[@]}"}")
      fi
      rest="$pre"
    done
    pend+=("${found[@]+"${found[@]}"}")
    [ ${#pend[@]} -gt 0 ] || pend=()
  done <<< "$1"
  SCMD="$out"
}
strip_heredocs "$cmd"

re='(^|[^[:alnum:]_.-])(gh|git)(\.exe)?[[:space:]][^
]*(pr[[:space:]]+merge|pulls/[^[:space:]]*/merge|(^|[^[:alnum:]_-])(merge|pull)([^[:alnum:]_-]|$))'
[[ $SCMD =~ $re ]] || exit 0

SUBS=()
TOK=()

find_close() {
  local k=$(( $1 + 1 )) d=1 ch qq=""
  while [ $k -lt $n ]; do
    ch="${s:k:1}"
    if [ -n "$qq" ]; then
      if [ "$ch" = "$qq" ]; then qq=""
      elif [ "$ch" = '\' ] && [ "$qq" = '"' ] && [ "$ps" = 0 ]; then k=$((k+1)); fi
    else
      case "$ch" in
        "'"|'"') qq="$ch" ;;
        '\') [ "$ps" = 0 ] && k=$((k+1)) ;;
        '(') d=$((d+1)) ;;
        ')') d=$((d-1)); [ $d -eq 0 ] && { R_IDX=$k; return; } ;;
      esac
    fi
    k=$((k+1))
  done
  R_IDX=$n
}

find_brace() {
  local k=$(( $1 + 1 )) d=1 ch
  while [ $k -lt $n ]; do
    ch="${s:k:1}"
    case "$ch" in
      '{') d=$((d+1)) ;;
      '}') d=$((d-1)); [ $d -eq 0 ] && { R_IDX=$k; return; } ;;
    esac
    k=$((k+1))
  done
  R_IDX=$n
}

find_tick() {
  local k=$(( $1 + 1 )) ch
  while [ $k -lt $n ]; do
    ch="${s:k:1}"
    case "$ch" in
      '\') k=$((k+1)) ;;
      '`') R_IDX=$k; return ;;
    esac
    k=$((k+1))
  done
  R_IDX=$n
}

add_sub() {
  SUBS+=("$1")
  w+="$SUB$(( ${#SUBS[@]} - 1 ))$SUB"
  inw=1
}

flush() {
  if [ "$inw" = 1 ]; then
    if [ "$drop" = 1 ]; then drop=0; else TOK+=("$w"); fi
  fi
  w=""; inw=0
}

sep() { flush; TOK+=("$SEP$1"); }

dollar() {
  local j=$(( i + 1 )) nx
  nx="${s:j:1}"
  inw=1
  case "$nx" in
    '(') find_close $j; add_sub "${s:j+1:R_IDX-j-1}"; i=$R_IDX ;;
    '{') find_brace $j; w+="$1{${s:j+1:R_IDX-j-1}}"; i=$R_IDX ;;
    "'") if [ "$1" = '$' ] && [ "$ps" = 0 ]; then q="'"; i=$j; else w+="$1"; fi ;;
    '"') if [ "$1" = '$' ] && [ "$ps" = 0 ]; then q='"'; i=$j; else w+="$1"; fi ;;
    *) w+="$1" ;;
  esac
}

tokenize() {
  local s="$1" ps="$2" n=${#1} i=0 c nx w="" inw=0 drop=0 q="" k
  TOK=()
  while [ $i -lt $n ]; do
    c="${s:i:1}"
    if [ "$q" = "'" ]; then
      if [ "$c" = "'" ]; then q=""; elif [ "$c" = '$' ]; then w+="$SQ"; else w+="$c"; fi
      i=$((i+1)); continue
    fi
    if [ "$q" = '"' ]; then
      case "$c" in
        '"') q="" ;;
        '\')
          if [ "$ps" = 0 ]; then
            nx="${s:i+1:1}"
            case "$nx" in
              '$') w+="$SQ"; i=$((i+1)) ;;
              '"'|'\'|'`') w+="$nx"; i=$((i+1)) ;;
              $'\n') i=$((i+1)) ;;
              *) w+='\' ;;
            esac
          else w+='\'; fi ;;
        '`')
          if [ "$ps" = 1 ]; then w+="${s:i+1:1}"; i=$((i+1))
          else find_tick $i; add_sub "${s:i+1:R_IDX-i-1}"; i=$R_IDX; fi ;;
        '$') dollar "$DQ" ;;
        *) w+="$c" ;;
      esac
      i=$((i+1)); continue
    fi
    case "$c" in
      ' '|$'\t'|$'\r') flush ;;
      $'\n') sep ';' ;;
      ';') sep ';'; [ "${s:i+1:1}" = ';' ] && i=$((i+1)) ;;
      '&')
        nx="${s:i+1:1}"
        if [ "$nx" = '&' ]; then sep '&&'; i=$((i+1))
        elif [ "$nx" = '>' ]; then
          flush; i=$((i+1)); [ "${s:i+1:1}" = '>' ] && i=$((i+1)); drop=1
        else sep '&'; fi ;;
      '|')
        nx="${s:i+1:1}"
        if [ "$nx" = '|' ]; then sep '||'; i=$((i+1))
        else sep '|'; [ "$nx" = '&' ] && i=$((i+1)); fi ;;
      '(') sep '(' ;;
      ')') sep ')' ;;
      '{'|'}')
        if [ "$ps" = 1 ]; then sep "$c"; else w+="$c"; inw=1; fi ;;
      '<'|'>')
        if [ "$inw" = 1 ] && [[ $w =~ ^[0-9]+$ ]]; then w=""; inw=0; else flush; fi
        if [ "${s:i+1:1}" = '(' ]; then
          find_close $((i+1)); add_sub "${s:i+2:R_IDX-i-2}"; i=$R_IDX
        else
          k=$((i+1))
          while :; do case "${s:k:1}" in '<'|'>'|'|') k=$((k+1)) ;; *) break ;; esac; done
          if [ "${s:k:1}" = '&' ]; then
            k=$((k+1))
            if [[ ${s:k:1} =~ [0-9-] ]]; then
              while [[ ${s:k:1} =~ [0-9-] ]]; do k=$((k+1)); done
            else drop=1; fi
          else
            [ "${s:k:1}" = '-' ] && [ "${s:i:2}" = '<<' ] && k=$((k+1))
            drop=1
          fi
          i=$((k-1))
        fi ;;
      "'") q="'"; inw=1 ;;
      '"') q='"'; inw=1 ;;
      '\')
        if [ "$ps" = 0 ]; then
          nx="${s:i+1:1}"
          if [ "$nx" = $'\n' ]; then :; elif [ "$nx" = '$' ]; then w+="$SQ"; inw=1; else w+="$nx"; inw=1; fi
          i=$((i+1))
        else w+='\'; inw=1; fi ;;
      '`')
        if [ "$ps" = 1 ]; then w+="${s:i+1:1}"; inw=1; i=$((i+1))
        else find_tick $i; add_sub "${s:i+1:R_IDX-i-1}"; i=$R_IDX; fi ;;
      '#')
        if [ "$inw" = 0 ]; then
          while [ $i -lt $n ] && [ "${s:i+1:1}" != $'\n' ]; do i=$((i+1)); done
        else w+="$c"; fi ;;
      '$') dollar '$' ;;
      *) w+="$c"; inw=1 ;;
    esac
    i=$((i+1))
  done
  sep ';'
}

VN=(); VV=(); POS=(); POS_SET=0
DIR=""; DEPTH=0
RK=(); RS=(); RR=(); RD=(); RH=()
CREATE_R=(); CREATE_D=(); R_HINT=""


var_get() {
  local k
  for (( k=${#VN[@]}-1; k>=0; k-- )); do
    [ "${VN[k]}" = "$1" ] && { R_VAL="${VV[k]}"; return 0; }
  done
  return 1
}
var_set() { VN+=("$1"); VV+=("$2"); }
var_trunc() { VN=("${VN[@]:0:$1}"); VV=("${VV[@]:0:$1}"); }

lookup() {
  local e="$1" name rest val set=0 pat
  R_VAL="$U"
  case "$e" in
    '@'|'*')
      if [ "$POS_SET" = 1 ]; then local IFS="$SPL"; R_VAL="${POS[*]-}"; fi
      return ;;
  esac
  if [[ $e =~ ^([A-Za-z_][A-Za-z0-9_]*|[0-9]+)(.*)$ ]]; then
    name="${BASH_REMATCH[1]}"; rest="${BASH_REMATCH[2]}"
  else return; fi
  if [[ $name =~ ^[0-9]+$ ]]; then
    if [ "$POS_SET" = 1 ] && [ "$name" -ge 1 ] && [ "$name" -le "${#POS[@]}" ]; then
      val="${POS[name-1]}"; set=1
    fi
  elif var_get "$name"; then val="$R_VAL"; set=1
  else
    case "$name" in
      HOME|USERPROFILE|TMPDIR|TEMP|TMP|USER|USERNAME)
        if [ -n "${!name+x}" ]; then val="${!name}"; set=1; fi ;;
    esac
  fi
  R_VAL="$U"
  case "$rest" in
    '') [ "$set" = 1 ] && R_VAL="$val" ;;
    %*|\#*)
      [ "$set" = 1 ] || return
      case "$val$rest" in *"$U"*|*'$'*|*"$DQ"*|*"$SUB"*) return ;; esac
      case "$rest" in
        %%*) pat="${rest:2}"; R_VAL="${val%%$pat}" ;;
        %*)  pat="${rest:1}"; R_VAL="${val%$pat}" ;;
        \#\#*) pat="${rest:2}"; R_VAL="${val##$pat}" ;;
        \#*) pat="${rest:1}"; R_VAL="${val#$pat}" ;;
      esac ;;
    :-*|-*)
      pat="${rest#:}"; pat="${pat#-}"
      if [ "$set" = 1 ] && [ -n "$val" ]; then R_VAL="$val"
      else case "$pat" in *'$'*|*"$DQ"*|*"$SUB"*) ;; *) R_VAL="$pat" ;; esac; fi ;;
  esac
}

expand() {
  local t="$1" n=${#1} i=0 c nx e out="" hit=0
  while [ $i -lt $n ]; do
    c="${t:i:1}"
    case "$c" in
      "$SQ") out+='$' ;;
      "$SUB")
        e="${t:i+1}"; e="${e%%"$SUB"*}"; i=$(( i + ${#e} + 1 ))
        eval_sub "$e"; out+="$U$R_HINT" ;;
      '$'|"$DQ")
        nx="${t:i+1:1}"
        case "$nx" in
          '{') e="${t:i+2}"; e="${e%%\}*}"; i=$(( i + ${#e} + 2 )); lookup "$e" ;;
          [0-9@*]) i=$((i+1)); lookup "$nx" ;;
          [A-Za-z_])
            [[ ${t:i+1} =~ ^[A-Za-z_][A-Za-z0-9_]*(:[A-Za-z_][A-Za-z0-9_]*)? ]]
            e="${BASH_REMATCH[0]}"; i=$(( i + ${#e} ))
            case "$e" in *:*) R_VAL="$U" ;; *) lookup "$e" ;; esac ;;
          '#'|'?'|'$'|'!'|'-') i=$((i+1)); R_VAL="$U" ;;
          *) out+='$'; i=$((i+1)); continue ;;
        esac
        if [ "$c" = '$' ] && [ "$ps" = 0 ]; then
          R_VAL="${R_VAL//[$' \t\n']/$SPL}"; hit=1
        fi
        out+="$R_VAL" ;;
      *) out+="$c" ;;
    esac
    i=$((i+1))
  done
  EXP=()
  if [ "$hit" = 0 ] || [[ $out != *"$SPL"* ]]; then EXP=("$out"); return; fi
  local part
  while :; do
    part="${out%%"$SPL"*}"
    [ -n "$part" ] && EXP+=("$part")
    [ "$part" = "$out" ] && break
    out="${out#*"$SPL"}"
  done
}

expand_join() {
  local a j=""; local -a all=()
  for a in "$@"; do expand "$a"; all+=("${EXP[@]}"); done
  local IFS=' '; R_VAL="${all[*]-}"
}

eval_sub() {
  R_HINT=""
  [ "$DEPTH" -ge 6 ] && return
  local sd="$DIR" nv=${#VN[@]} nc=${#CREATE_R[@]}
  DEPTH=$((DEPTH+1))
  tokenize "${SUBS[$1]}" "$ps"
  eval_tokens
  DEPTH=$((DEPTH-1)); DIR="$sd"; var_trunc "$nv"
  R_HINT=""
  [ ${#CREATE_R[@]} -gt "$nc" ] && R_HINT="$HNT$(( ${#CREATE_R[@]} - 1 ))"
}

eval_string() {
  [ "$DEPTH" -ge 6 ] && return
  local ps="$2"
  DEPTH=$((DEPTH+1))
  strip_heredocs "$1"
  tokenize "$SCMD" "$ps"
  eval_tokens
  DEPTH=$((DEPTH-1))
}

resolve_dir() {
  local d="$1" base="$DIR" alt
  R_VAL="$U"
  case "$d" in *"$U"*) return ;; esac
  d="${d//\\//}"
  case "$d" in '~') d="${HOME:-}" ;; '~/'*) d="${HOME:-}/${d:2}" ;; esac
  case "$d" in
    /*|[A-Za-z]:/*) ;;
    -) return ;;
    *) case "$base" in ''|*"$U"*) return ;; esac; d="$base/$d" ;;
  esac
  if [ -d "$d" ]; then R_VAL="$d"; return; fi
  alt=""
  if [[ $d =~ ^([A-Za-z]):(/.*)$ ]]; then
    alt="/$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:upper:]' '[:lower:]')${BASH_REMATCH[2]}"
  elif [[ $d =~ ^/([A-Za-z])(/.*)?$ ]]; then
    alt="${BASH_REMATCH[1]}:${BASH_REMATCH[2]:-/}"
  fi
  [ -n "$alt" ] && [ -d "$alt" ] && R_VAL="$alt"
}

is_kw() {
  case "$1" in
    if|then|else|elif|fi|do|done|while|until|'!'|'{'|'}'|time|esac|function|';;') return 0 ;;
  esac
  return 1
}

disp() {
  local v="$1"
  [[ $v =~ ^(.*)$HNT[0-9]+(.*)$ ]] && v="${BASH_REMATCH[1]}${BASH_REMATCH[2]}"
  v="${v//"$U"/?}"; v="${v//"$SQ"/\$}"; v="${v//"$DQ"/\$}"
  R_VAL="$v"
}

add_req() {
  local kind="$1" sel="$2" repo="$3" how="$4" dir="${5-$DIR}" key k
  case "$repo" in *"$U"*) repo="$U" ;; esac
  if [ "$kind" = view ] && [[ $sel =~ ^$U$HNT([0-9]+)$ ]]; then
    k="${BASH_REMATCH[1]}"
    repo="${CREATE_R[k]}"; dir="${CREATE_D[k]}"
  fi
  if [ "$kind" = view ]; then
    case "$sel" in
      https://*/pull/*|http://*/pull/*) case "$sel" in *"$U"*) ;; *) repo=""; dir="$PWD" ;; esac ;;
    esac
    case "$sel" in
      *"$U"*)
        if [ "$repo" = "$U" ]; then kind=fail
        elif [ -z "$repo" ]; then case "$dir" in ''|*"$U"*) kind=fail ;; *) kind=list ;; esac
        else kind=list; fi ;;
      *)
        if [ "$repo" = "$U" ]; then
          kind=fail
        elif [ -z "$repo" ]; then
          case "$dir" in ''|*"$U"*) kind=fail ;; esac
        fi ;;
    esac
  fi
  [ "$kind" = list ] && sel=""
  [ -n "$repo" ] && [ "$repo" != "$U" ] && dir="$PWD"
  key="$kind|$sel|$repo|$dir"
  for (( k=0; k<${#RK[@]}; k++ )); do
    [ "${RK[k]}|${RS[k]}|${RR[k]}|${RD[k]}" = "$key" ] && return
  done
  RK+=("$kind"); RS+=("$sel"); RR+=("$repo"); RD+=("$dir"); RH+=("$how")
}

do_gh() {
  local g=$1 j a repo="" sel="" k xa=0 m
  local -a sub=()
  for (( j=0; j<g; j++ )); do
    case "${X[j]##*/}" in xargs|xargs.exe|parallel) xa=1 ;; esac
  done
  if var_get GH_REPO; then repo="$R_VAL"; fi
  [ -n "$GHREPO_PREFIX" ] && repo="$GHREPO_PREFIX"
  for (( j=g+1; j<${#X[@]}; j++ )); do
    a="${X[j]}"
    case "$a" in
      -R|--repo) j=$((j+1)); repo="${X[j]-}" ;;
      --repo=*) repo="${a#--repo=}" ;;
      *) sub+=("$a") ;;
    esac
  done
  if [ "${sub[0]-}" = pr ] && [ "${sub[1]-}" = merge ]; then
    for (( k=2; k<${#sub[@]}; k++ )); do
      a="${sub[k]}"
      case "$a" in
        -t|--subject|-b|--body|-F|--body-file|-A|--author-email|--match-head-commit) k=$((k+1)) ;;
        -*) ;;
        *) [ -z "$sel" ] && sel="$a" ;;
      esac
    done
    [ "$xa" = 1 ] && sel="$U"
    disp "$sel"
    add_req view "$sel" "$repo" "Command: gh pr merge${sel:+ $R_VAL}"
  elif [ "${sub[0]-}" = pr ] && [ "${sub[1]-}" = create ]; then
    case "$repo" in *"$U"*) repo="$U" ;; esac
    CREATE_R+=("$repo"); CREATE_D+=("$DIR")
  elif [ "${sub[0]-}" = api ]; then
    for a in "${sub[@]}"; do
      if [[ $a =~ repos/([^/]+/[^/]+)/pulls/([^/]+)/merge ]]; then
        m="${BASH_REMATCH[1]}"; k="${BASH_REMATCH[2]}"
        case "$m" in *"{"*) m="" ;; esac
        disp "$k"
        add_req view "$k" "$m" "Command: gh api .../pulls/${R_VAL}/merge"
      fi
    done
  fi
}

do_git() {
  local g=$1 j verb dir="$DIR" branch rm
  local -a args=()
  j=$((g+1))
  while [ $j -lt ${#X[@]} ]; do
    case "${X[j]}" in
      -C) resolve_dir "${X[j+1]-}"; dir="$R_VAL"; j=$((j+2)) ;;
      -c) j=$((j+2)) ;;
      -*) j=$((j+1)) ;;
      *) break ;;
    esac
  done
  verb="${X[j]-}"
  [ "$verb" = merge ] || [ "$verb" = pull ] || return
  j=$((j+1))
  while [ $j -lt ${#X[@]} ]; do
    case "${X[j]}" in
      -m|-s|-X|--strategy|--strategy-option|-F|--file) j=$((j+1)) ;;
      -*) ;;
      *) args+=("${X[j]}") ;;
    esac
    j=$((j+1))
  done
  if [ "$verb" = pull ]; then branch="${args[1]-}"
  else
    branch="${args[0]-}"
    case "$branch" in
      */*)
        for rm in origin upstream $(cd "$dir" 2>/dev/null && git remote 2>/dev/null); do
          case "$branch" in "$rm"/*) branch="${branch#"$rm"/}" ;; esac
        done ;;
    esac
  fi
  [ -n "$branch" ] || return
  case "$branch" in *"$U"*|main|master|test|HEAD|FETCH_HEAD) return ;; esac
  case "$dir" in ''|*"$U"*) return ;; esac
  add_req head "$branch" "" "Command: git ${verb} ${branch}" "$dir"
}

process_segment() {
  local -a W=("$@") X=()
  local a nm GHREPO_PREFIX="" j
  while [ ${#W[@]} -gt 0 ] && is_kw "${W[0]}"; do W=("${W[@]:1}"); done
  [ ${#W[@]} -gt 0 ] || return
  if [ "$ps" = 1 ]; then
    if [[ ${W[0]} =~ ^\$([A-Za-z_][A-Za-z0-9_]*)$ ]] && [ "${W[1]-}" = "=" ]; then
      nm="${BASH_REMATCH[1]}"; expand_join "${W[@]:2}"; var_set "$nm" "$R_VAL"; return
    fi
    if [[ ${W[0]} =~ ^\$([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      nm="${BASH_REMATCH[1]}"; expand_join "${BASH_REMATCH[2]}" "${W[@]:1}"; var_set "$nm" "$R_VAL"; return
    fi
  fi
  local -a pre=()
  while [ ${#W[@]} -gt 0 ] && [[ ${W[0]} =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; do pre+=("${W[0]}"); W=("${W[@]:1}"); done
  for a in "${pre[@]+"${pre[@]}"}"; do
    nm="${a%%=*}"; expand_join "${a#*=}"
    if [ ${#W[@]} -eq 0 ]; then var_set "$nm" "$R_VAL"
    elif [ "$nm" = GH_REPO ]; then GHREPO_PREFIX="$R_VAL"; fi
  done
  [ ${#W[@]} -gt 0 ] || return
  case "${W[0]}" in
    export|local|declare|typeset|readonly)
      for a in "${W[@]:1}"; do
        if [[ $a =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then nm="${a%%=*}"; expand_join "${a#*=}"; var_set "$nm" "$R_VAL"; fi
      done
      return ;;
    set)
      if [ "${W[1]-}" = "--" ]; then
        POS=(); POS_SET=1
        for a in "${W[@]:2}"; do expand "$a"; POS+=("${EXP[@]}"); done
      fi
      return ;;
    shift) [ "$POS_SET" = 1 ] && POS=("${POS[@]:1}"); return ;;
    read)
      for a in "${W[@]:1}"; do [[ $a =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && var_set "$a" "$U"; done
      return ;;
    cd|pushd|chdir|Set-Location|set-location|sl|Push-Location|push-location)
      a=""
      for (( j=1; j<${#W[@]}; j++ )); do
        case "${W[j]}" in -Path|-LiteralPath|-path|-literalpath|-L|-P|-e|-q) ;; *) a="${W[j]}"; break ;; esac
      done
      if [ -z "$a" ]; then R_VAL="${HOME:-$U}"; [ -d "$R_VAL" ] || R_VAL="$U"
      else expand_join "$a"; resolve_dir "$R_VAL"; fi
      DIR="$R_VAL"
      return ;;
    popd|Pop-Location|pop-location) DIR="$U"; return ;;
  esac
  for a in "${W[@]}"; do expand "$a"; X+=("${EXP[@]}"); done
  [ ${#X[@]} -gt 0 ] || return
  for (( j=0; j<${#X[@]}; j++ )); do
    case "${X[j]##*/}" in
      bash|sh|zsh|bash.exe|sh.exe)
        if [ "${X[j+1]-}" = "-c" ] && [ -n "${X[j+2]-}" ]; then eval_string "${X[j+2]}" 0; return; fi ;;
      pwsh|powershell|pwsh.exe|powershell.exe)
        case "${X[j+1]-}" in -c|-C|-Command|-command) [ -n "${X[j+2]-}" ] && { eval_string "${X[j+2]}" 1; return; } ;; esac ;;
      eval)
        if [ "$j" = 0 ]; then local IFS=' '; eval_string "${X[*]:1}" "$ps"; return; fi ;;
    esac
  done
  for (( j=0; j<${#X[@]}; j++ )); do
    case "${X[j]##*/}" in
      gh|gh.exe) do_gh "$j"; return ;;
      git|git.exe) do_git "$j"; return ;;
    esac
  done
}

eval_tokens() {
  local -a T=("${TOK[@]}")
  eval_range 0 ${#T[@]}
}

eval_range() {
  local a=$1 b=$2 k=$1 e tk fw nm d bs be cnt nv
  local -a seg=() vals=() dstack=() vstack=()
  while [ $k -lt $b ]; do
    tk="${T[k]}"
    if [ "${tk:0:1}" = "$SEP" ]; then
      case "${tk:1}" in
        '(') dstack+=("$DIR"); vstack+=("${#VN[@]}") ;;
        ')')
          if [ ${#dstack[@]} -gt 0 ]; then
            DIR="${dstack[${#dstack[@]}-1]}"; dstack=("${dstack[@]:0:${#dstack[@]}-1}")
            var_trunc "${vstack[${#vstack[@]}-1]}"; vstack=("${vstack[@]:0:${#vstack[@]}-1}")
          fi ;;
      esac
      k=$((k+1)); continue
    fi
    e=$k
    while [ $e -lt $b ] && [ "${T[e]:0:1}" != "$SEP" ]; do e=$((e+1)); done
    seg=("${T[@]:k:e-k}")
    while [ ${#seg[@]} -gt 0 ] && is_kw "${seg[0]}"; do seg=("${seg[@]:1}"); done
    if [ "${seg[0]-}" = for ] && [ ${#seg[@]} -ge 2 ]; then
      nm="${seg[1]}"; vals=()
      if [ "${seg[2]-}" = in ]; then
        for tk in "${seg[@]:3}"; do expand "$tk"; vals+=("${EXP[@]}"); done
      elif [ "$POS_SET" = 1 ]; then vals=("${POS[@]+"${POS[@]}"}")
      else vals=("$U"); fi
      [[ $nm =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || { nm=""; vals=("$U"); }
      d=0; bs=-1; be=$b
      fw=$e
      while [ $fw -lt $b ]; do
        if [ "${T[fw]:0:1}" = "$SEP" ]; then fw=$((fw+1)); continue; fi
        if [ $fw -eq 0 ] || [ "${T[fw-1]:0:1}" = "$SEP" ]; then
          case "${T[fw]}" in
            do) d=$((d+1)); [ $bs -lt 0 ] && bs=$fw ;;
            done) d=$((d-1)); if [ $d -le 0 ] && [ $bs -ge 0 ]; then be=$fw; break; fi ;;
          esac
        fi
        fw=$((fw+1))
      done
      [ $bs -lt 0 ] && bs=$e
      cnt=0
      for tk in "${vals[@]+"${vals[@]}"}"; do
        cnt=$((cnt+1)); [ $cnt -gt 40 ] && tk="$U"
        [ -n "$nm" ] && var_set "$nm" "$tk"
        eval_range "$bs" "$be"
        [ $cnt -gt 40 ] && break
      done
      [ ${#vals[@]} -eq 0 ] && { [ -n "$nm" ] && var_set "$nm" "$U"; eval_range "$bs" "$be"; }
      k=$((be+1)); continue
    fi
    [ ${#seg[@]} -gt 0 ] && process_segment "${seg[@]}"
    k=$e
  done
}

re='"cwd"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)"'
if [[ $INPUT =~ $re ]]; then
  cwd="${BASH_REMATCH[1]}"; cwd="${cwd//\\\\//}"
  ps=0; resolve_dir "$cwd"; DIR="$R_VAL"
else
  DIR="$PWD"
fi

ps=$PS
tokenize "$SCMD" "$PS"
eval_tokens

[ ${#RK[@]} -gt 0 ] || exit 0

emit() {
  [ -n "$EVENT_LIB" ] || EVENT_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)/../metrics/hook_event.sh"
  ( [ -f "$EVENT_LIB" ] && . "$EVENT_LIB" && type hook_event >/dev/null 2>&1 \
    && hook_event merge-guard "$1" "$2" "${#cmd}" ) >/dev/null 2>&1 </dev/null
}

ask() {
  local esc bs dq
  bs='\'; dq='"'
  esc="$1"
  esc="${esc//"$bs"/"$bs$bs"}"
  esc="${esc//"$dq"/"$bs$dq"}"
  esc="${esc//$'\r'/}"
  esc="${esc//$'\n'/ }"
  esc="${esc//$'\t'/ }"
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"%s"}}\n' "$esc"
  emit ask "$2"
  exit 0
}

if [ ${#RK[@]} -gt 20 ]; then
  ask "Merge check: this command merges more than 20 pull requests, too many to check who opened each one. Merge only PRs you opened, or ones their authors asked you to merge." unreadable
fi

command -v gh >/dev/null 2>&1 || exit 0
TO=""; command -v timeout >/dev/null 2>&1 && TO="timeout 7"
WD="$(mktemp -d 2>/dev/null || { d="${TMPDIR:-/tmp}/blz-mg.$$"; mkdir -p "$d" && echo "$d"; })"
trap 'rm -rf "$WD"' EXIT

me="$ME_OVERRIDE"
login_job=0
if [ -z "$me" ]; then
  if [ -f "$LOGIN_CACHE" ]; then
    IFS=$'\t' read -r c_me c_at < "$LOGIN_CACHE" 2>/dev/null || true
    printf -v now '%(%s)T' -1
    case "${c_at:-x}" in *[!0-9]*) ;; *) [ $(( now - c_at )) -lt 86400 ] && me="${c_me:-}" ;; esac
  fi
  if [ -z "$me" ]; then
    ( $TO gh api user --jq .login > "$WD/me" 2>/dev/null ) &
    login_job=1
  fi
fi

for (( k=0; k<${#RK[@]}; k++ )); do
  kind="${RK[k]}"; sel="${RS[k]}"; repo="${RR[k]}"; dir="${RD[k]}"
  rargs=(); [ -n "$repo" ] && rargs=(-R "$repo")
  sargs=(); [ -n "$sel" ] && sargs=("$sel")
  case "$kind" in
    view)
      ( cd "$dir" 2>/dev/null || exit 1
        $TO gh pr view "${sargs[@]+"${sargs[@]}"}" "${rargs[@]+"${rargs[@]}"}" --json number,title,author \
          --jq '"\(.number)\t\(.author.login)\t\(.title)"' > "$WD/$k.out" 2>/dev/null
        echo $? > "$WD/$k.rc" ) & ;;
    list)
      ( cd "$dir" 2>/dev/null || exit 1
        $TO gh pr list "${rargs[@]+"${rargs[@]}"}" --state open --limit 100 --json number,author \
          --jq '.[]|"\(.number)\t\(.author.login)"' > "$WD/$k.out" 2>/dev/null
        echo $? > "$WD/$k.rc" ) & ;;
    head)
      ( cd "$dir" 2>/dev/null || exit 1
        $TO gh pr list --head "$sel" --state open --limit 1 --json number,title,author \
          --jq '.[]|"\(.number)\t\(.author.login)\t\(.title)"' > "$WD/$k.out" 2>/dev/null
        echo $? > "$WD/$k.rc" ) & ;;
  esac
done
wait

if [ "$login_job" = 1 ]; then
  me=""; IFS=$' \t\r' read -r me < "$WD/me" 2>/dev/null
  if [ -n "$me" ]; then
    printf -v now '%(%s)T' -1
    printf '%s\t%s\n' "$me" "$now" > "$LOGIN_CACHE.$$" 2>/dev/null && mv -f "$LOGIN_CACHE.$$" "$LOGIN_CACHE" 2>/dev/null
  elif [ -f "$LOGIN_CACHE" ]; then
    IFS=$'\t' read -r me c_at < "$LOGIN_CACHE" 2>/dev/null || me=""
  fi
fi
me_lc="${me,,}"

rule=own
checked=0
for (( k=0; k<${#RK[@]}; k++ )); do
  kind="${RK[k]}"; how="${RH[k]}"
  out=""; [ -f "$WD/$k.out" ] && { IFS= read -r -d '' out < "$WD/$k.out"; out="${out//$'\r'/}"; out="${out%$'\n'}"; }
  rc=1; [ -f "$WD/$k.rc" ] && read -r rc < "$WD/$k.rc"
  case "$kind" in
    fail)
      ask "Merge check: could not read this pull request on GitHub, so it is not clear who opened it. ${how}. Merge only a PR you opened, or one its author asked you to." unreadable ;;
    view|head)
      info="${out%%$'\n'*}"
      if [ -z "$info" ]; then
        [ "$kind" = head ] && continue
        ask "Merge check: could not read this pull request on GitHub, so it is not clear who opened it. ${how}. Merge only a PR you opened, or one its author asked you to." unreadable
      fi
      num="${info%%$'\t'*}"; rest="${info#*$'\t'}"
      author="${rest%%$'\t'*}"; title="${rest#*$'\t'}"
      [ "$kind" = head ] && how="${how} (the branch of open PR #${num}); merging it locally and pushing ships it without the PR"
      checked=1
      if [ -z "$me" ]; then
        ask "Merge check: PR #${num} \"${title}\" was opened by ${author}. Could not read your GitHub login to compare. ${how}. Merge only if this PR is yours or ${author} asked you to." nologin
      fi
      if [ "${author,,}" != "$me_lc" ]; then
        ask "STOP: this merges someone else's work. PR #${num} \"${title}\" was opened by ${author}, not by you (${me}). ${how}. Say yes only if ${author} asked you to merge it. Otherwise say no and merge only your own PR." other
      fi ;;
    list)
      if [ "$rc" != 0 ]; then
        ask "Merge check: could not read this pull request on GitHub, so it is not clear who opened it. ${how}. Merge only a PR you opened, or one its author asked you to." unreadable
      fi
      checked=1
      [ -n "$out" ] || { rule=unresolved-own; continue; }
      if [ -z "$me" ]; then
        ask "Merge check: the PR number in this command is only known when it runs, and your GitHub login could not be read to compare with the authors of the open PRs. ${how}. Merge only PRs you opened, or ones their authors asked you to merge." nologin
      fi
      others=""
      while IFS=$'\t' read -r pn pa; do
        [ -n "$pn" ] || continue
        [ "${pa,,}" = "$me_lc" ] || others+="${others:+, }#${pn} by ${pa}"
      done <<< "$out"
      if [ -n "$others" ]; then
        where="${RR[k]}"; [ -n "$where" ] || where="this repository"
        ask "STOP: the PR number in this command is only known when it runs, so it could merge any open PR in ${where}, and some were opened by someone else: ${others}. ${how}. Say yes only if the command cannot reach those PRs, or their authors asked you to merge them." other
      fi
      rule=unresolved-own ;;
  esac
done
[ "$checked" = 1 ] && emit allow "$rule"
exit 0
