"""Verify TimeProvider.System is the production default and the console app's clock advances in real time."""

import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

TOLERANCE = timedelta(seconds=1)
MINIMUM_ADVANCE = timedelta(milliseconds=80)
PRODUCTION_DEFAULT = "TimeProvider.System"
SOURCE_FILES = ("Program.cs", "TimestampReader.cs")
TIMESTAMP = r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)"
PAIR_LINE = re.compile(rf"^[ \t]*{TIMESTAMP}[ \t]*/[ \t]*{TIMESTAMP}[ \t]*$", re.MULTILINE)


def parse_utc(text):
    seconds, _, fraction = text.rstrip("Z").partition(".")
    moment = datetime.strptime(seconds, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    return moment + timedelta(microseconds=int(fraction[:6].ljust(6, "0") or 0))


def verdict(sources, output, window_start, window_end):
    """Return a failure message, or None when the sources and console output pass."""
    if not any(PRODUCTION_DEFAULT in source for source in sources):
        return f"{PRODUCTION_DEFAULT} appears in neither Program.cs nor TimestampReader.cs"
    lines = PAIR_LINE.findall(output)
    if len(lines) != 2:
        return f"expected two lines of 'UTC timestamp / UTC timestamp' but got: {output.strip()[-500:]!r}"
    before, after = ([parse_utc(text) for text in line] for line in lines)
    if any(first > second for first, second in (before, after)):
        return f"a pair has its first timestamp after its second: {lines}"
    if not all(window_start - TOLERANCE <= moment <= window_end + TOLERANCE for moment in before + after):
        return f"timestamps {lines} are outside the real UTC window {window_start:%H:%M:%S.%f} to {window_end:%H:%M:%S.%f}"
    advance = after[0] - before[1]
    if advance < MINIMUM_ADVANCE:
        return f"the clock advanced {advance.total_seconds() * 1000:.0f} ms across the program's 100 ms delay: {lines}"
    return None


def main():
    sources = [Path("ManualClock", name).read_text(encoding="utf-8") for name in SOURCE_FILES]
    window_start = datetime.now(timezone.utc)
    run = subprocess.run(
        ["dotnet", "run", "--project", "ManualClock", "--nologo"],
        capture_output=True, text=True, encoding="utf-8",
    )
    window_end = datetime.now(timezone.utc)
    if run.returncode != 0:
        sys.exit(f"ManualClock production check failed: dotnet run exited {run.returncode}: {run.stderr.strip()[-500:]}")
    problem = verdict(sources, run.stdout, window_start, window_end)
    if problem:
        sys.exit(f"ManualClock production check failed: {problem}")
    print("Production console app printed ordered timestamps from a real UTC clock that advanced across the delay")


if __name__ == "__main__":
    main()
