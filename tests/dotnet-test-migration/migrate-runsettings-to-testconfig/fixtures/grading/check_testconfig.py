"""Grader-only assertions over the migrated Microsoft.Testing.Platform configuration.

Usage:
  check_testconfig.py mstest KEY EXPECTED [KEY EXPECTED ...]
      KEY is a dotted path under the "mstest" section (case-insensitive). EXPECTED is a
      '|'-separated list of accepted values compared case-insensitively; '<absent>' accepts a
      missing key.
  check_testconfig.py hangdump TIMEOUT_SECONDS TYPE
      Requires hang dumps enabled with the given timeout and dump type, configured in
      testconfig.json (commandLineOptions / commandLineOptionDefaults) or in
      TestingPlatformCommandLineArguments of a project or props file.
"""

import glob
import json
import re
import shlex
import sys

ABSENT = "<absent>"


def strip_jsonc(text):
    out, i, n, in_str = [], 0, len(text), False
    while i < n:
        c = text[i]
        if in_str:
            out.append(c)
            if c == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 1
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
            out.append(c)
        elif text.startswith("//", i):
            while i < n and text[i] != "\n":
                i += 1
            continue
        elif text.startswith("/*", i):
            end = text.find("*/", i + 2)
            i = n if end < 0 else end + 2
            continue
        else:
            out.append(c)
        i += 1
    return re.sub(r",(\s*[}\]])", r"\1", "".join(out))


def lower_keys(value):
    if isinstance(value, dict):
        return {k.lower(): lower_keys(v) for k, v in value.items()}
    if isinstance(value, list):
        return [lower_keys(v) for v in value]
    return value


def merge(into, other):
    for k, v in other.items():
        if isinstance(v, dict) and isinstance(into.get(k), dict):
            merge(into[k], v)
        else:
            into[k] = v


def load_config(required=True):
    paths = sorted(set(glob.glob("testconfig.json") + glob.glob("*.testconfig.json")))
    if not paths and required:
        sys.exit("FAIL: no testconfig.json or <AssemblyName>.testconfig.json next to the project")
    config = {}
    for path in paths:
        with open(path, encoding="utf-8-sig") as f:
            merge(config, lower_keys(json.loads(strip_jsonc(f.read()))))
    return config


def normalize(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, list) and len(value) == 1:
        return normalize(value[0])
    return str(value).strip().lower()


def check_mstest(args):
    if len(args) % 2:
        sys.exit("usage: mstest KEY EXPECTED [KEY EXPECTED ...]")
    node = load_config().get("mstest", {})
    failures = []
    for key, expected in zip(args[::2], args[1::2]):
        value = node
        for part in key.lower().split("."):
            value = value.get(part, ABSENT) if isinstance(value, dict) else ABSENT
        accepted = [e.lower() for e in expected.split("|")]
        actual = ABSENT if value == ABSENT else normalize(value)
        if actual not in accepted:
            failures.append(f"mstest.{key} = {actual!r}, expected one of {accepted}")
    if failures:
        sys.exit("FAIL: " + "; ".join(failures))


UNIT_SECONDS = [
    (r"ms|mils?|milliseconds?", 0.001),
    (r"s|secs?|seconds?", 1),
    (r"m|mins?|minutes?", 60),
    (r"h|hours?", 3600),
    (r"d|days?", 86400),
]


def to_seconds(text):
    match = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([a-z]*)", text)
    if not match:
        return None
    number, suffix = float(match.group(1)), match.group(2)
    if not suffix:
        return number / 1000
    for pattern, factor in UNIT_SECONDS:
        if re.fullmatch(pattern, suffix):
            return number * factor
    return None


def collect_hangdump_options():
    options = {}
    config = load_config(required=False)
    for section in ("commandlineoptiondefaults", "commandlineoptions"):
        for name, value in config.get(section, {}).items():
            options[name.lstrip("-")] = value
    for path in glob.glob("**/*.csproj", recursive=True) + glob.glob("**/*.props", recursive=True):
        if re.search(r"(^|[\\/])(bin|obj)[\\/]", path):
            continue
        with open(path, encoding="utf-8-sig") as f:
            text = f.read()
        pattern = r"<TestingPlatformCommandLineArguments[^>]*>(.*?)</TestingPlatformCommandLineArguments>"
        for args in re.findall(pattern, text, re.S):
            tokens = shlex.split(args.replace("$(TestingPlatformCommandLineArguments)", ""))
            for i, token in enumerate(tokens):
                if token.lower().startswith("--hangdump"):
                    has_value = i + 1 < len(tokens) and not tokens[i + 1].startswith("--")
                    options[token.lower().lstrip("-")] = tokens[i + 1] if has_value else True
    return options


def check_hangdump(args):
    timeout_seconds, dump_type = float(args[0]), args[1].lower()
    options = collect_hangdump_options()
    failures = []
    enabled = options.get("hangdump", ABSENT)
    if enabled == ABSENT or normalize(enabled) in ("false", "", "[]"):
        failures.append("hang dump collection is not enabled")
    timeout = options.get("hangdump-timeout", ABSENT)
    seconds = None if timeout == ABSENT else to_seconds(normalize(timeout))
    if seconds is None or abs(seconds - timeout_seconds) > 0.001:
        failures.append(f"hangdump-timeout is {timeout!r}, expected {timeout_seconds:g}s")
    kind = options.get("hangdump-type", ABSENT)
    if kind == ABSENT or normalize(kind) != dump_type:
        failures.append(f"hangdump-type is {kind!r}, expected {dump_type!r}")
    if failures:
        sys.exit("FAIL: " + "; ".join(failures))


if __name__ == "__main__":
    commands = {"mstest": check_mstest, "hangdump": check_hangdump}
    if len(sys.argv) < 2 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    commands[sys.argv[1]](sys.argv[2:])
