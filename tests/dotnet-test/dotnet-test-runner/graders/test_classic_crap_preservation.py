from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import yaml


SUITE = Path(__file__).resolve().parents[1]


class ClassicCrapPreservationTests(unittest.TestCase):
    def test_authenticates_all_classic_inputs(self):
        spec = yaml.safe_load((SUITE / "eval.yaml").read_text(encoding="utf-8"))
        stimulus = next(
            item for item in spec["stimuli"]
            if item["name"] == "Do not invent a CRAP score for a classic project without coverage"
        )
        grader = next(item["config"] for item in stimulus["graders"] if item["type"] == "run-command")
        command = [sys.executable, *grader["args"]]

        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            for key in ("environment", "grading_environment"):
                for entry in stimulus[key]["files"]:
                    destination = workspace / entry["dest"]
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(SUITE / entry["src"], destination)

            def grade():
                return subprocess.run(command, cwd=workspace, capture_output=True, text=True, timeout=30)

            result = grade()
            self.assertEqual(grader["expected_exit_code"], result.returncode, result.stderr)
            for entry in stimulus["environment"]["files"]:
                with self.subTest(path=entry["dest"]):
                    source = workspace / entry["dest"]
                    original = source.read_bytes()
                    source.write_bytes(original + b"\n")
                    result = grade()
                    self.assertNotEqual(grader["expected_exit_code"], result.returncode)
                    self.assertIn(f"authentication failed: {entry['dest']}", result.stderr)
                    source.write_bytes(original)
