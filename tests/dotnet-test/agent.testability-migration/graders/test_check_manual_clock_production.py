from datetime import datetime, timedelta, timezone
import unittest

from check_manual_clock_production import verdict


START = datetime(2026, 12, 11, 10, 0, 0, tzinfo=timezone.utc)
END = START + timedelta(seconds=5)
SOURCES = ["new TimestampReader(TimeProvider.System)", "public sealed class TimestampReader"]


def stamp(offset_ms):
    moment = START + timedelta(milliseconds=offset_ms)
    return f"{moment:%Y-%m-%dT%H:%M:%S}.{moment.microsecond:06d}0Z"


def pair(first_ms, second_ms):
    return f"{stamp(first_ms)} / {stamp(second_ms)}"


def output(*pairs):
    return "\n".join(pairs) + "\n"


class ManualClockProductionTests(unittest.TestCase):
    def check(self, text, sources=SOURCES):
        return verdict(sources, text, START, END)

    def test_advancing_real_clock_passes(self):
        self.assertIsNone(self.check(output(pair(1000, 1001), pair(1120, 1121))))

    def test_identical_timestamps_within_each_pair_pass_when_pairs_advance(self):
        self.assertIsNone(self.check(output(pair(1000, 1000), pair(1120, 1120))))

    def test_startup_snapshot_of_the_system_clock_fails(self):
        problem = self.check(output(pair(1000, 1000), pair(1000, 1000)))
        self.assertIn("advanced 0 ms", problem)

    def test_frozen_epoch_fails(self):
        epoch = "1970-01-01T00:00:00.0000000Z"
        problem = self.check(output(f"{epoch} / {epoch}", f"{epoch} / {epoch}"))
        self.assertIn("outside the real UTC window", problem)

    def test_missing_production_default_fails(self):
        problem = self.check(output(pair(1000, 1001), pair(1120, 1121)), sources=["new TimestampReader(clock)"])
        self.assertIn("TimeProvider.System", problem)

    def test_missing_or_short_output_fails(self):
        for text in ("", output(pair(1000, 1001)), "not a timestamp\n"):
            with self.subTest(text=text):
                self.assertIn("expected two lines", self.check(text))

    def test_extra_output_lines_fail(self):
        self.assertIn("expected two lines", self.check(output(pair(1000, 1001), pair(1120, 1121), pair(1240, 1241))))

    def test_pair_with_first_after_second_fails(self):
        self.assertIn("after its second", self.check(output(pair(1002, 1001), pair(1120, 1121))))

    def test_timestamps_without_utc_designator_fail(self):
        text = "2026-12-11T10:00:01.0000000+01:00 / 2026-12-11T10:00:01.0010000+01:00\n"
        self.assertIn("expected two lines", self.check(text + text))


if __name__ == "__main__":
    unittest.main()
