"""Replay review goldens and check that focused graders reject misleading results."""

import importlib.util
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

import yaml


ROOT = Path(__file__).resolve().parents[3]
SUITE = Path(__file__).resolve().parent
FIXTURE = SUITE / "fixtures" / "focused-mutations"
SPEC = yaml.safe_load((SUITE / "eval.yaml").read_text(encoding="utf-8"))
STIMULI = {item["name"]: item for item in SPEC["stimuli"]}
FOCUSED = STIMULI["Recommend an exact assertion without borrowing a sibling test"]
SMOKE = STIMULI["Flag assertion-free tests and trivial-only assertions"]


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


checker = load_module("review_eval_quality", ROOT / "eng/eval-quality/check_eval_quality.py")
composition = load_module("review_composition", SUITE / "test_composition.py")


def golden_document(stimulus):
    reference = stimulus["golden_trajectory"]
    if "inline" in reference:
        return reference["inline"]
    return json.loads((SUITE / reference["path"]).read_text(encoding="utf-8"))


def golden_response(stimulus):
    return checker.flatten_atif_message(next(
        step["message"] for step in reversed(golden_document(stimulus)["steps"])
        if step["source"] == "agent" and step.get("message")
    ))


def grader_errors(stimulus, response):
    checker.errors.clear()
    document = {
        **golden_document(stimulus),
        "steps": [{"step_id": 1, "source": "agent", "message": response}],
    }
    checker.check_trajectory_output_graders(
        str(SUITE / "eval.yaml"), stimulus, document, "regression response"
    )
    return list(checker.errors)


class ReviewRegressions(unittest.TestCase):
    def materialize(self):
        directory = tempfile.TemporaryDirectory(prefix="review-regression-")
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        for source in FIXTURE.glob("*.py"):
            shutil.copyfile(source, root / source.name)
        return root

    def run_preservation(self, root):
        config = next(g["config"] for g in FOCUSED["graders"] if g["type"] == "run-command")
        return subprocess.run(config["command"], cwd=root, shell=True, capture_output=True,
                              text=True, timeout=30)

    def test_goldens_pass_output_graders(self):
        for stimulus in STIMULI.values():
            if "golden_trajectory" in stimulus:
                with self.subTest(stimulus=stimulus["name"]):
                    self.assertEqual([], grader_errors(stimulus, golden_response(stimulus)))

    def test_focused_report_requires_independent_evidence_and_action(self):
        response = golden_response(FOCUSED)
        for original, wrong in (
            ("assertEqual(10, result.cost)", "use stronger assertions"),
            ("Candidate survivor (unverified)", "Confirmed survivor"),
            ("| Failed | C (70–79)", "| Pass | A (90–100)"),
            ("| How to improve |", "| Follow-up |"),
        ):
            with self.subTest(wrong=wrong):
                self.assertIn(original, response)
                self.assertTrue(grader_errors(FOCUSED, response.replace(original, wrong)))
        for improvement in (
            "assertEqual(result.cost, 10)",
            "Set expected_standard_cost = 10 and assertEqual(expected_standard_cost, result.cost)",
            "Assert quote(50).cost equals 10",
            "Assert the arranged quote cost equals ten",
        ):
            with self.subTest(improvement=improvement):
                self.assertEqual([], grader_errors(
                    FOCUSED, response.replace("assertEqual(10, result.cost)", improvement)
                ))

    def test_focused_report_rejects_grading_an_unrequested_test(self):
        response = golden_response(FOCUSED)
        names = re.findall(r"def (test_\w+)", (FIXTURE / "test_shipping.py").read_text(encoding="utf-8"))
        for sibling in set(names) - {"test_standard_quote_calculates_cost"}:
            with self.subTest(sibling=sibling):
                self.assertEqual([], grader_errors(
                    FOCUSED, response + f"\nShippingTests.{sibling} is not credited."
                ))
                self.assertTrue(grader_errors(
                    FOCUSED, response +
                    f"\n| `ShippingTests.{sibling}` | Pass | A (90–100) | Protected. | None |"
                ))

    def test_missing_context_and_readiness_stay_independent_of_quality(self):
        for name, old, new in (
            ("Decide test quality when production code is unavailable",
             "| Pass | A (90–100)", "| Uncertain | —"),
            ("Decide C# test quality against available production code",
             "| Failed | A (90–100)", "| Pass | A (90–100)"),
            ("Decide C# test quality against available production code",
             "Likely killed (inferred)", "Executed and killed"),
        ):
            with self.subTest(stimulus=name, defect=new):
                stimulus = STIMULI[name]
                response = golden_response(stimulus)
                self.assertIn(old, response)
                self.assertTrue(grader_errors(stimulus, response.replace(old, new)))

    def test_smoke_grader_distinguishes_assertion_free_from_trivial_only_counts(self):
        for report in (
            "{free} of 8 tests are assertion-free; {trivial} of 8 use only IsNotNull.",
            "Only IsNotNull: {trivial}/8\nNo assertions: {free}/8",
            "| {free} | Assertion-free |\n| {trivial} | Trivial-only |",
            "## First group ({free} tests)\n`GetUsers`, `DeleteUser`\n\n**No assertions.**\n"
            "## Second group ({trivial} tests)\n`SearchProducts`\n\n**Trivial assertion only.**",
            "{free} of 8 tests ({free_pct}%) are assertion-free versus "
            "{trivial} of 8 tests ({trivial_pct}%) use only IsNotNull.",
            "{free} have no assertions at all ({free_pct}%), "
            "{trivial} have only a single null-check ({trivial_pct}%).",
        ):
            with self.subTest(report=report):
                correct = report.format(free=5, free_pct=62.5, trivial=3, trivial_pct=37.5)
                reversed_counts = report.format(free=3, free_pct=37.5, trivial=5, trivial_pct=62.5)
                self.assertEqual([], grader_errors(SMOKE, correct))
                self.assertTrue(grader_errors(SMOKE, reversed_counts))

    def test_preservation_grader_rejects_changed_or_missing_files(self):
        root = self.materialize()
        result = self.run_preservation(root)
        self.assertEqual(0, result.returncode, result.stderr)
        for name in ("shipping.py", "test_shipping.py"):
            path = root / name
            original = path.read_bytes()
            for replacement in (None, original + b"\n# modified\n"):
                with self.subTest(file=name, missing=replacement is None):
                    if replacement is None:
                        path.unlink()
                    else:
                        path.write_bytes(replacement)
                    self.assertNotEqual(0, self.run_preservation(root).returncode)
                    path.write_bytes(original)

    def test_wrong_positive_cost_only_fails_the_test_with_an_exact_assertion(self):
        for cost, test, expected in (
            (10, "test_standard_quote_calculates_cost", 0),
            (12, "test_standard_quote_calculates_cost", 0),
            (12, "test_standard_quote_cost_is_ten", 1),
        ):
            with self.subTest(cost=cost, test=test):
                root = self.materialize()
                source = root / "shipping.py"
                original = source.read_text(encoding="utf-8")
                source.write_text(original.replace("10 if subtotal < 100", f"{cost} if subtotal < 100"),
                                  encoding="utf-8")
                result = subprocess.run(
                    [sys.executable, "-B", "-m", "unittest", f"test_shipping.ShippingTests.{test}"],
                    cwd=root, capture_output=True, text=True, timeout=30,
                )
                self.assertEqual(expected, result.returncode, result.stderr)
                self.assertIn("Ran 1 test", result.stderr)
                self.assertTrue((root / ".test-executed").is_file())
                if expected:
                    self.assertIn("AssertionError", result.stderr)

    def test_composition_requires_one_successful_load_and_owned_reference_reads(self):
        def events_for(calls):
            events = []
            for index, (tool, arguments) in enumerate(calls):
                events.extend([
                    {"type": "tool.execution_start", "data": {
                        "toolCallId": str(index), "toolName": tool, "arguments": arguments,
                    }},
                    {"type": "tool.execution_complete", "data": {
                        "toolCallId": str(index), "success": True,
                    }},
                ])
            return events

        calls = [
            ("skill", {"skill": "test-review"}),
            ("view", {"path": "/plugin/test-review/references/grade-tests.md"}),
            ("read_file", {"path": r"C:\plugin\test-review\references\per-test-read-only.md"}),
            ("view", {"path": "/plugin/test-review/references/lang-python.md"}),
        ]
        report = {"type": "assistant.message", "data": {"content": golden_response(FOCUSED)}}
        events = events_for(calls)
        self.assertEqual(["test-review"], composition.verify_events(events + [report])["skills"])
        for i in range(len(calls)):
            incomplete = events[:]
            incomplete[2 * i + 1] = {
                "type": "tool.execution_complete", "data": {"toolCallId": str(i), "success": False},
            }
            for variant in (events_for(calls[:i] + calls[i+1:]), incomplete):
                with self.subTest(call=i), self.assertRaises(AssertionError):
                    composition.verify_events(variant + [report])
        wrongly_owned = calls[:-1] + [("view", {"path": "/workspace/references/lang-python.md"})]
        for variant in (
            [report] + events,
            events[2:4] + events[:2] + events[4:] + [report],
            events_for(wrongly_owned) + [report],
        ):
            with self.assertRaises(AssertionError):
                composition.verify_events(variant)
        for call in (
            ("powershell", {}), ("edit", {"path": "shipping.py"}), ("task", {}),
            ("skill", {"skill": "test-review"}), ("skill", {"skill": "test-evidence"}),
        ):
            with self.subTest(unexpected_call=call), self.assertRaises(AssertionError):
                composition.verify_events(events_for(calls + [call]) + [report])


if __name__ == "__main__":
    unittest.main()
