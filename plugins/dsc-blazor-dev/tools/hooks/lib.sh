#!/usr/bin/env bash
#
# Shared tests for blazor-dev hook scripts. Source it; it defines functions and prints nothing.
#
#   blz_is_dotnet_ws      a solution or project file at the session folder or one level down
#   blz_is_initialized    /blazor-dev:blazor-initialize ran here (rules marker at the session
#                         folder or an ancestor, up to the repository root)
#   blz_bcdev_enabled     the bc-dev plugin is enabled here: the last of the user settings.json,
#                         the project's .claude/settings.json and .claude/settings.local.json that
#                         sets `"bc-dev@<marketplace>": true|false` in enabledPlugins wins (local
#                         over project over user). bc-dev ships the same generic nudges (git
#                         branch policy, VS Code workspace folders) for any repo, so with both
#                         plugins installed blazor-dev leaves those to it instead of saying
#                         everything twice.
#   blz_bcdev_shared_guards  bc-dev is enabled AND its installed version is 11.3.0 or later, the
#                         first that runs the same comment-guard (Razor aware) and merge guard as
#                         this plugin. The version comes from plugins/installed_plugins.json (the
#                         bc-dev@<marketplace> entry enabled above, scope user or this project;
#                         the lowest when several apply). Unknown, older or unreadable -> false,
#                         so blazor-dev runs its own guards: an older bc-dev comment-guard breaks
#                         .razor markup. The lookup starts python, so its answer is cached in
#                         BLZ_BCDEV_CACHE (default ~/.claude/blz-plugin-data/bcdev-version.cache)
#                         keyed by the file's mtime and the project folder.
#   blz_python            prints the ONE python interpreter that really runs (python3, python
#                         or the `py` launcher), or nothing. On Windows `python3` is often the
#                         Microsoft Store stub: `command -v` finds it and every call fails with
#                         "Python was not found". Up to 2.10 the metrics scripts took the first
#                         name on PATH, so on those machines every SubagentStop parse, session
#                         total and heartbeat failed silently. Checking starts python (~50 ms),
#                         so the answer is cached in BLZ_PYTHON_CACHE (default
#                         ~/.claude/blz-plugin-data/python.cmd) and trusted while that name is
#                         still on PATH. Delete the file to force a new check.
#
# Test overrides: BLZ_ASSUME_DOTNET_WS, BLZ_ASSUME_INITIALIZED, BLZ_ASSUME_BCDEV = 1 | 0;
# BLZ_ASSUME_BCDEV_VERSION = <version> (only read when bc-dev counts as enabled).

blz_is_dotnet_ws() {
  case "${BLZ_ASSUME_DOTNET_WS:-}" in 1) return 0 ;; 0) return 1 ;; esac
  local f
  for f in ./*.sln ./*.slnx ./*.csproj ./*.fsproj ./*/*.sln ./*/*.slnx ./*/*.csproj ./*/*.fsproj; do
    [ -f "$f" ] && return 0
  done
  return 1
}

blz_is_initialized() {
  case "${BLZ_ASSUME_INITIALIZED:-}" in 1) return 0 ;; 0) return 1 ;; esac
  local d p i
  d="$(pwd)"
  for i in 1 2 3 4 5 6; do
    [ -f "$d/.claude/rules/csharp-guidelines.md" ] && return 0
    [ -e "$d/.git" ] && return 1
    p="$(dirname "$d")"
    [ "$p" = "$d" ] && return 1
    d="$p"
  done
  return 1
}

_blz_config_dir() { printf '%s' "${CLAUDE_CONFIG_DIR:-${HOME:-${USERPROFILE:-.}}/.claude}"; }
_blz_project_dir() { printf '%s' "${CLAUDE_PROJECT_DIR:-$(pwd)}"; }

# Prints `<key> <true|false>` for the bc-dev@... entry that decides, or nothing.
_blz_bcdev_setting() {
  local f line val="" key=""
  for f in "$(_blz_config_dir)/settings.json" "$(_blz_project_dir)/.claude/settings.json" \
           "$(_blz_project_dir)/.claude/settings.local.json"; do
    [ -f "$f" ] || continue
    line="$(grep -oE '"bc-dev@[^"]*"[[:space:]]*:[[:space:]]*(true|false)' "$f" 2>/dev/null | tail -1)"
    [ -n "$line" ] || continue
    key="$(printf '%s' "$line" | sed -E 's/^"([^"]*)".*/\1/')"
    val="${line##*[[:space:]:]}"
  done
  [ -n "$val" ] && printf '%s %s\n' "$key" "$val"
}

blz_bcdev_enabled() {
  case "${BLZ_ASSUME_BCDEV:-}" in 1) return 0 ;; 0) return 1 ;; esac
  local s
  s="$(_blz_bcdev_setting)"
  [ "${s##* }" = true ]
}

# Installed version of the enabled bc-dev, or nothing when unknown.
blz_bcdev_version() {
  if [ -n "${BLZ_ASSUME_BCDEV_VERSION+x}" ]; then printf '%s\n' "$BLZ_ASSUME_BCDEV_VERSION"; return 0; fi
  local key ip proj mt cache line PY v
  key="$(_blz_bcdev_setting)"; key="${key% *}"
  [ -n "$key" ] || return 0
  ip="$(_blz_config_dir)/plugins/installed_plugins.json"
  [ -f "$ip" ] || return 0
  proj="$(_blz_project_dir)"
  mt="$(stat -c %Y "$ip" 2>/dev/null || stat -f %m "$ip" 2>/dev/null || date -r "$ip" +%s 2>/dev/null)"
  cache="${BLZ_BCDEV_CACHE:-${HOME:-${USERPROFILE:-.}}/.claude/blz-plugin-data/bcdev-version.cache}"
  if [ -n "$mt" ] && [ -r "$cache" ] && IFS= read -r line < "$cache" 2>/dev/null; then
    line="${line%$'\r'}"
    case "$line" in "$mt|$key|$proj|"*) printf '%s\n' "${line##*|}"; return 0 ;; esac
  fi
  PY="$(blz_python)"
  [ -n "$PY" ] || return 0
  local pip="$ip" pproj="$proj"
  if command -v cygpath >/dev/null 2>&1; then pip="$(cygpath -m "$ip")"; pproj="$(cygpath -m "$proj")"; fi
  v="$("$PY" -c '
import json, os, re, sys
key, proj = sys.argv[2], os.path.normcase(os.path.abspath(sys.argv[3]))
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(0)
ents = (d.get("plugins") if isinstance(d, dict) and isinstance(d.get("plugins"), dict) else d) or {}
ents = ents.get(key) if isinstance(ents, dict) else None
if isinstance(ents, dict):
    ents = [ents]
vers = []
for e in ents or []:
    if not isinstance(e, dict):
        continue
    pp = e.get("projectPath")
    if e.get("scope", "user") != "user" and pp and os.path.normcase(os.path.abspath(pp)) != proj:
        continue
    v = str(e.get("version") or os.path.basename(str(e.get("installPath") or "").rstrip("/\\")))
    n = [int(x) for x in re.findall(r"\d+", v)[:3]]
    if not n:
        print(""); sys.exit(0)
    vers.append((n + [0, 0, 0])[:3])
if vers:
    print(".".join(map(str, min(vers))))
' "$pip" "$key" "$pproj" 2>/dev/null)"
  v="${v%$'\r'}"
  if [ -n "$mt" ]; then
    mkdir -p "${cache%/*}" 2>/dev/null
    printf '%s|%s|%s|%s\n' "$mt" "$key" "$proj" "$v" > "$cache" 2>/dev/null
  fi
  printf '%s\n' "$v"
}

# 0 when `$1` (x.y.z) is at least `$2`.
_blz_version_ge() {
  local IFS=. a b i
  read -r -a a <<< "$1"; read -r -a b <<< "$2"
  for i in 0 1 2; do
    case "${a[i]:-0}" in *[!0-9]*|'') return 1 ;; esac
    [ "${a[i]:-0}" -gt "${b[i]:-0}" ] && return 0
    [ "${a[i]:-0}" -lt "${b[i]:-0}" ] && return 1
  done
  return 0
}

blz_bcdev_shared_guards() {
  blz_bcdev_enabled || return 1
  local v
  v="$(blz_bcdev_version)"
  [ -n "$v" ] && _blz_version_ge "$v" 11.3.0
}

blz_python() {
  local f="${BLZ_PYTHON_CACHE:-${HOME:-${USERPROFILE:-.}}/.claude/blz-plugin-data/python.cmd}" c=""
  [ -r "$f" ] && IFS= read -r c < "$f" 2>/dev/null
  c="${c%$'\r'}"
  case "$c" in
    python3|python|py) command -v "$c" >/dev/null 2>&1 && { printf '%s\n' "$c"; return 0; } ;;
  esac
  for c in python3 python py; do
    command -v "$c" >/dev/null 2>&1 || continue
    "$c" -c '' >/dev/null 2>&1 || continue
    mkdir -p "${f%/*}" 2>/dev/null
    printf '%s' "$c" > "$f" 2>/dev/null
    printf '%s\n' "$c"
    return 0
  done
  return 0
}
