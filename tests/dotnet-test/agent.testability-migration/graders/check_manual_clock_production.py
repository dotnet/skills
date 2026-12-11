"""Verify the production default is TimeProvider.System by running ManualClock against a grader-owned clock."""

import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

PRODUCTION_DEFAULT = "TimeProvider.System"
SOURCE_FILES = ("Program.cs", "TimestampReader.cs")
PRODUCTION_DEFAULT_USE = re.compile(r"(?:global::)?(?:System\.)?TimeProvider\.System\b")
GRADER_CLOCK = "global::ManualClockGrader.SteppingClock.Instance"
EXPECTED_LINE = "2045-06-07T05:09:10.1234567Z / 2045-06-07T05:09:11.1234568Z"
GRADER_CLOCK_SOURCE = """namespace ManualClockGrader;

// Reads start at 2045-06-07T08:09:10.1234567+03:00 and advance 1.0000001 seconds per call,
// so truncating or rounding wrappers change the printed fractional ticks.
public sealed class SteppingClock : TimeProvider
{
    public static readonly TimeProvider Instance = new SteppingClock();

    private static readonly DateTimeOffset Start = new DateTimeOffset(2045, 6, 7, 8, 9, 10, TimeSpan.FromHours(3)).AddTicks(1_234_567);
    private long reads;

    public override DateTimeOffset GetUtcNow() => Start.AddTicks(reads++ * 10_000_001);
}
"""


def verdict(sources, output, expected_line=EXPECTED_LINE):
    """Return a failure message, or None when the sources and console output pass."""
    if not any(PRODUCTION_DEFAULT in source for source in sources):
        return f"{PRODUCTION_DEFAULT} appears in neither Program.cs nor TimestampReader.cs"
    lines = [line.strip() for line in output.splitlines()]
    if lines.count(expected_line) != 1:
        return (f"with {PRODUCTION_DEFAULT} replaced by a stepping clock the app must print exactly one line "
                f"{expected_line!r}, but printed: {output.strip()[-500:]!r}")
    return None


def run_with_grader_clock(project_directory, work_directory):
    """Copy the project, route every TimeProvider.System use to the grader clock, and run the copy."""
    copy = Path(work_directory, "ManualClock")
    shutil.copytree(project_directory, copy, ignore=shutil.ignore_patterns("bin", "obj"))
    for source in copy.rglob("*.cs"):
        text = source.read_text(encoding="utf-8")
        source.write_text(PRODUCTION_DEFAULT_USE.sub(GRADER_CLOCK, text), encoding="utf-8")
    copy.joinpath("GraderSteppingClock.cs").write_text(GRADER_CLOCK_SOURCE, encoding="utf-8")
    return subprocess.run(
        ["dotnet", "run", "--project", str(copy), "--nologo"],
        capture_output=True, text=True, encoding="utf-8",
    )


def main():
    project_directory = Path("ManualClock")
    sources = [project_directory.joinpath(name).read_text(encoding="utf-8") for name in SOURCE_FILES]
    with tempfile.TemporaryDirectory() as work_directory:
        run = run_with_grader_clock(project_directory, work_directory)
    if run.returncode != 0:
        sys.exit(f"ManualClock production check failed: dotnet run exited {run.returncode}: "
                 f"{(run.stdout + run.stderr).strip()[-500:]}")
    problem = verdict(sources, run.stdout)
    if problem:
        sys.exit(f"ManualClock production check failed: {problem}")
    print("Production console app printed the grader clock's successive UTC readings in order")


if __name__ == "__main__":
    main()
