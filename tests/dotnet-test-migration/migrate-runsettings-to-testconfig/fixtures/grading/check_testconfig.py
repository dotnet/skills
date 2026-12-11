"""Grader-only assertions over the migrated Microsoft.Testing.Platform configuration.

Usage:
  check_testconfig.py settings PROJECT KEY EXPECTED [KEY EXPECTED ...]
      KEY is a case-insensitive dotted JSON path. EXPECTED is a
      '|'-separated list of accepted values compared case-insensitively; '<absent>' accepts a
      missing key.
  check_testconfig.py hangdump PROJECT TIMEOUT_SECONDS TYPE
      Requires hang dumps enabled with the given timeout and dump type, configured in
      testconfig.json (commandLineOptions / commandLineOptionDefaults) or in
      the project's evaluated TestingPlatformCommandLineArguments.
  check_testconfig.py nunit PROJECT PARAMETER
      Requires the parameter in the active JSON file and two workers in active NUnit settings.
"""

import json
import re
import shlex
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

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


def runner_inputs(project):
    project = Path(project).resolve(strict=True)
    result = subprocess.run(
        ["dotnet", "msbuild", project.name, "-restore", "-target:Build", "-nologo",
         "-getProperty:TargetPath,TestingPlatformCommandLineArguments"],
        cwd=project.parent, capture_output=True, text=True, encoding="utf-8",
    )
    if result.returncode:
        sys.exit(f"FAIL: could not build {project.name}\n{result.stdout}{result.stderr}")
    properties = json.loads(result.stdout)["Properties"]
    output = Path(properties["TargetPath"])
    lexer = shlex.shlex(properties["TestingPlatformCommandLineArguments"], posix=True)
    lexer.whitespace_split = True
    lexer.commenters = ""
    lexer.escape = ""
    tokens = list(lexer)
    return project.parent, output.with_suffix(".testconfig.json"), tokens


def option_value(tokens, option):
    if option not in tokens:
        return None
    index = tokens.index(option) + 1
    if index == len(tokens) or tokens[index].startswith("--"):
        sys.exit(f"FAIL: {option} has no argument")
    return tokens[index]


def load_config(project_dir, default, tokens, required=True):
    selected = option_value(tokens, "--config-file")
    path = project_dir / selected if selected is not None else default
    if not path.is_file():
        if required or selected is not None:
            sys.exit(f"FAIL: configuration selected by the runner does not exist: {path}")
        return {}
    return lower_keys(json.loads(strip_jsonc(path.read_text(encoding="utf-8-sig"))))


def normalize(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, list) and len(value) == 1:
        return normalize(value[0])
    return str(value).strip().lower()


def check_settings(args):
    project, *pairs = args
    if not pairs or len(pairs) % 2:
        sys.exit(__doc__)
    node = load_config(*runner_inputs(project))
    failures = []
    for key, expected in zip(pairs[::2], pairs[1::2]):
        value = node
        for part in key.lower().split("."):
            value = value.get(part, ABSENT) if isinstance(value, dict) else ABSENT
        accepted = [e.lower() for e in expected.split("|")]
        actual = ABSENT if value == ABSENT else normalize(value)
        if actual not in accepted:
            failures.append(f"{key} = {actual!r}, expected one of {accepted}")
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


def config_options(config):
    options = {}
    for section in ("commandlineoptiondefaults", "commandlineoptions"):
        for name, value in config.get(section, {}).items():
            options[name.lstrip("-")] = value
    return options


def check_hangdump(args):
    project, seconds_arg, dump_type = args
    timeout_seconds = float(seconds_arg)
    project_dir, default, tokens = runner_inputs(project)
    config = load_config(project_dir, default, tokens, required=False)
    options = config_options(config)
    for option in ("--hangdump-timeout", "--hangdump-type"):
        if option in tokens:
            options[option[2:]] = option_value(tokens, option)
    failures = []
    # Passive defaults can supply arguments but cannot enable a flag.
    enabled = "--hangdump" in tokens or config.get("commandlineoptions", {}).get("hangdump") is True
    if not enabled:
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


def check_nunit(args):
    project, expected_parameter = args
    project_dir, default, tokens = runner_inputs(project)
    config = load_config(project_dir, default, tokens)
    if "nunit" in config:
        sys.exit("FAIL: the NUnit adapter ignores the nunit JSON section")
    parameters = config_options(config).get("test-parameter", [])
    if expected_parameter not in (parameters if isinstance(parameters, list) else [parameters]):
        sys.exit(f"FAIL: expected test-parameter {expected_parameter!r} in the selected JSON")
    settings = option_value(tokens, "--settings")
    if settings is None:
        sys.exit("FAIL: no --settings file selected for the NUnit worker count")
    workers = ET.parse(project_dir / settings).findtext("NUnit/NumberOfTestWorkers")
    if workers is None or workers.strip() != "2":
        sys.exit(f"FAIL: expected two NUnit workers, got {workers!r}")


if __name__ == "__main__":
    commands = {"settings": check_settings, "hangdump": check_hangdump, "nunit": check_nunit}
    if len(sys.argv) < 2 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    commands[sys.argv[1]](sys.argv[2:])
