#!/usr/bin/env bash
#
# Spec guard (answers mode) -- see the header of spec_guard.py for what it checks and why.
#   answers_hook.sh  PostToolUse AskUserQuestion, .NET workspaces only: records each answer as
#                    A-<n> in <git toplevel>/.dsc/answers.jsonl (one file shared by bc-dev and
#                    blazor-dev, git-ignored; legacy .aldc/.blz files are still read). The same
#                    question and answer from the same session within 120 s reuse the ref.
#   write_check.sh / shell_check.sh: deny any other write of that file.
# Contract: decision JSON on stdout, exit 0; nothing to say -> silent. No working python -> silent.
# Kill switch: BLZ_SPEC_GUARD_DISABLE=1. Self-test: python tools/spec-guard/test_spec_guard.py
set -uo pipefail
[ "${BLZ_SPEC_GUARD_DISABLE:-}" = "1" ] && exit 0
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for c in python3 python py; do
  command -v "$c" >/dev/null 2>&1 || continue
  "$c" -c '' >/dev/null 2>&1 || continue
  exec "$c" "$here/spec_guard.py" answers --plugin blz
done
exit 0
