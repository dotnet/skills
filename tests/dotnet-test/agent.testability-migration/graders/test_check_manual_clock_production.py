import unittest

from check_manual_clock_production import EXPECTED_LINE, PRODUCTION_DEFAULT_USE, verdict


SOURCES = ["new TimestampReader(TimeProvider.System)", "public sealed class TimestampReader"]
FIRST, SECOND = EXPECTED_LINE.split(" / ")


class ManualClockProductionTests(unittest.TestCase):
    def check(self, output, sources=SOURCES):
        return verdict(sources, output)

    def test_exact_successive_readings_pass(self):
        self.assertIsNone(self.check(EXPECTED_LINE + "\n"))

    def test_build_noise_around_the_expected_line_is_ignored(self):
        self.assertIsNone(self.check(f"warning CS8600: noise\n  {EXPECTED_LINE}  \r\nDone\n"))

    def test_startup_snapshot_repeating_the_first_reading_fails(self):
        self.assertIsNotNone(self.check(f"{FIRST} / {FIRST}\n"))

    def test_cached_every_other_read_fails(self):
        self.assertIsNotNone(self.check(f"{FIRST} / {FIRST}\n"))
        self.assertIsNotNone(self.check(f"{SECOND} / {SECOND}\n"))

    def test_constant_offset_fails(self):
        self.assertIsNotNone(self.check("2045-06-07T05:09:10.6234567Z / 2045-06-07T05:09:11.6234568Z\n"))

    def test_wrapper_truncating_to_whole_seconds_fails(self):
        self.assertIsNotNone(self.check("2045-06-07T05:09:10.0000000Z / 2045-06-07T05:09:11.0000000Z\n"))

    def test_wrong_reading_order_fails(self):
        self.assertIsNotNone(self.check(f"{SECOND} / {FIRST}\n"))

    def test_non_utc_rendering_fails(self):
        self.assertIsNotNone(self.check("2045-06-07T08:09:10.1234567 / 2045-06-07T08:09:11.1234568\n"))

    def test_missing_production_default_fails(self):
        problem = self.check(EXPECTED_LINE, sources=["new TimestampReader(clock)"])
        self.assertIn("TimeProvider.System", problem)

    def test_empty_or_short_output_fails(self):
        for text in ("", "\n", FIRST + "\n", "not a timestamp\n"):
            with self.subTest(text=text):
                self.assertIsNotNone(self.check(text))

    def test_repeated_expected_line_fails(self):
        self.assertIsNotNone(self.check(EXPECTED_LINE + "\n" + EXPECTED_LINE + "\n"))

    def test_every_spelling_of_the_production_default_is_replaced(self):
        text = "a(TimeProvider.System); b(System.TimeProvider.System); c(global::System.TimeProvider.System); d ?? TimeProvider.System;"
        self.assertEqual(PRODUCTION_DEFAULT_USE.sub("X", text), "a(X); b(X); c(X); d ?? X;")


if __name__ == "__main__":
    unittest.main()
