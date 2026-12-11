from pathlib import Path
import unittest

import yaml

SUITE = Path(__file__).resolve().parent
SPEC = yaml.safe_load((SUITE / "eval.yaml").read_text(encoding="utf-8-sig"))
PROBES = {"DelayedRenewalProbe", "FeatureFlagsProbe", "HttpClientProbe", "ReadyToMigrateProbe"}


class ProbeStagingTests(unittest.TestCase):
    def test_probe_directories_are_the_expected_set(self):
        self.assertEqual(PROBES, {path.name for path in (SUITE / "graders").glob("*Probe") if path.is_dir()})

    def test_probes_and_mutants_are_staged_for_grading_only(self):
        staged = set()
        for stimulus in SPEC["stimuli"]:
            agent_visible = {entry["src"] for entry in stimulus.get("environment", {}).get("files", [])}
            for entry in stimulus.get("grading_environment", {}).get("files", []):
                self.assertTrue((SUITE / entry["src"]).exists(), entry["src"])
                self.assertTrue(entry["dest"].startswith(".grading/"), entry["dest"])
                staged.add(Path(entry["src"]).name)
            self.assertFalse(
                [src for src in agent_visible if src.startswith("graders/")],
                f"{stimulus['name']} exposes grader files to the agent",
            )
        self.assertTrue(PROBES <= staged, PROBES - staged)


if __name__ == "__main__":
    unittest.main()
