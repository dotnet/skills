#!/usr/bin/env bash

# Only use for reads. Buffer each attempt so a failed page cannot leak partial data.
weekly_eval_api_get() (
  local tmp attempt status
  tmp="$(mktemp -d)" || exit 1
  trap 'rm -f "$tmp/stdout" "$tmp/stderr"; rmdir "$tmp"' EXIT
  for attempt in 1 2 3; do
    if gh api --method GET "$@" > "$tmp/stdout" 2> "$tmp/stderr"; then
      cat "$tmp/stderr" >&2
      cat "$tmp/stdout"
      return
    else
      status=$?
    fi
    cat "$tmp/stderr" >&2
    if [ "$attempt" -eq 3 ] ||
      ! grep -Eq 'received from peer|connection reset by peer|unexpected EOF|i/o timeout|HTTP (500|502|503|504)([^0-9]|$)' "$tmp/stderr"; then
      return "$status"
    fi
    printf '::warning::Weekly evaluation evidence read failed (attempt %s/3); retrying.\n' "$attempt" >&2
    sleep "$((attempt * 2))"
  done
)
