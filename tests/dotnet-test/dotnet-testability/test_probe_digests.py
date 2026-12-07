from pathlib import Path
import hashlib
import unittest

SUITE = Path(__file__).resolve().parent
PROBE = SUITE / "graders" / "ReadyToMigrateProbe"


class ProbeDigestTests(unittest.TestCase):
    def test_embedded_digests_match_probe_files(self):
        eval_text = (SUITE / "eval.yaml").read_text(encoding="utf-8-sig")
        for name in ("Program.cs", "ReadyToMigrateProbe.csproj"):
            canonical = (PROBE / name).read_bytes().decode("utf-8-sig").replace("\r\n", "\n")
            digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            self.assertEqual(2, eval_text.count(f"'.eval/ReadyToMigrateProbe/{name}':'{digest}'"), name)


if __name__ == "__main__":
    unittest.main()
