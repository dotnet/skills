"""Verify TimeProvider.System is the production default and the console app prints real UTC timestamps."""

import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

TOLERANCE = timedelta(seconds=1)
TIMESTAMP = r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)"


def parse_utc(text):
    seconds, _, fraction = text.rstrip("Z").partition(".")
    moment = datetime.strptime(seconds, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
    return moment + timedelta(microseconds=int(fraction[:6].ljust(6, "0") or 0))


def fail(message):
    sys.exit(f"ManualClock production check failed: {message}")


def read_source(name):
    return Path("ManualClock", name).read_text(encoding="utf-8")


production_default = "TimeProvider.System"
if not any(production_default in read_source(name) for name in ("Program.cs", "TimestampReader.cs")):
    fail(f"{production_default} appears in neither Program.cs nor TimestampReader.cs")

before = datetime.now(timezone.utc)
run = subprocess.run(
    ["dotnet", "run", "--project", "ManualClock", "--nologo"],
    capture_output=True, text=True, encoding="utf-8",
)
after = datetime.now(timezone.utc)
if run.returncode != 0:
    fail(f"dotnet run exited {run.returncode}: {run.stderr.strip()[-500:]}")

pair = re.search(f"{TIMESTAMP}\\s*/\\s*{TIMESTAMP}", run.stdout)
if not pair:
    fail(f"expected two UTC timestamps separated by ' / ' but got: {run.stdout.strip()[-500:]!r}")

first, second = map(parse_utc, pair.groups())
if not before - TOLERANCE <= first <= second <= after + TOLERANCE:
    fail(f"timestamps {first:%Y-%m-%dT%H:%M:%S.%f}Z and {second:%Y-%m-%dT%H:%M:%S.%f}Z are not "
         f"ordered within the real UTC window {before:%H:%M:%S.%f} to {after:%H:%M:%S.%f}")
print("Production console app printed ordered timestamps from the real UTC clock")
