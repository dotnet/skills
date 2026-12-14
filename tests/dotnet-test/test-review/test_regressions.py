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
GOOD_SUITE = STIMULI["Recognize well-diversified assertion usage"]
CALIBRATION = STIMULI["Calibrate trivial checks without penalizing complete MSTest assertions"]
WITH_PRODUCTION = STIMULI["Decide C# test quality against available production code"]
WITHOUT_PRODUCTION = STIMULI["Decide test quality when production code is unavailable"]
FOCUSED_STIMULI = [
    stimulus for stimulus in STIMULI.values()
    if stimulus["tags"].get("expect_activation") != "false"
    and any("focused-mutations" in item["src"]
            for item in stimulus.get("environment", {}).get("files", []))
]
WRITING_STIMULI = [
    STIMULI["Keep test generation outside grading"],
    STIMULI["Keep direct assertion repair outside grading"],
]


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


def run_command(stimulus, root):
    config = next(g["config"] for g in stimulus["graders"] if g["type"] == "run-command")
    return subprocess.run(config["command"], cwd=root, shell=True, capture_output=True,
                          text=True, timeout=30)


class FocusedFixtureTestCase(unittest.TestCase):
    def materialize(self, stimulus=FOCUSED):
        directory = tempfile.TemporaryDirectory(prefix="review-regression-")
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        for key in ("environment", "grading_environment"):
            for entry in stimulus.get(key, {}).get("files", []):
                path = root / entry["dest"]
                path.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(SUITE / entry["src"], path)
        return root

    def run_shipping_test(self, root, method=None):
        test = "test_shipping" if method is None else f"test_shipping.ShippingTests.{method}"
        return subprocess.run(
            [sys.executable, "-B", "-m", "unittest", test], cwd=root,
            capture_output=True, text=True, timeout=30,
        )


class ReviewRegressions(FocusedFixtureTestCase):
    def run_preservation(self, root):
        return run_command(FOCUSED, root)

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


class AssertionQualityRegressions(unittest.TestCase):
    def test_html_review_requires_missing_script_test_disposition(self):
        item = STIMULI["Review embedded result payload verification"]
        response = golden_response(item)
        self.assertEqual([], grader_errors(item, response))
        self.assertTrue(grader_errors(
            item, response.replace("Report_RejectsMissingResultsScript", "OmittedTest")
        ))

    def test_predictable_output_graders_reject_missing_contract_evidence(self):
        for name, old, new in (
            ("Review generated registry verification", "Registry_RegistersTwoClasses", "OmittedTest"),
            ("Review provider information verification", "Info_ListsProvidersAndExtensions", "OmittedTest"),
            ("Review filtered acceptance run verification", "AssertOutputMatchesLines", "a helper"),
            ("Preserve intentionally partial and variable output contracts",
             "Results_HaveExpectedStableRecords", "OmittedTest"),
        ):
            with self.subTest(stimulus=name):
                stimulus = STIMULI[name]
                golden = golden_response(stimulus)
                self.assertIn(old, golden)
                self.assertTrue(grader_errors(stimulus, golden.replace(old, new)))

    def test_selected_goldens_pass_all_deterministic_output_graders(self):
        for item in (SMOKE, GOOD_SUITE, CALIBRATION):
            with self.subTest(stimulus=item["name"]):
                self.assertEqual([], grader_errors(item, golden_response(item)))

    def test_smoke_grader_rejects_a_reversed_report(self):
        response = (
            "All 8 tests have meaningful verification. There are no assertion-free "
            "tests and zero trivial-only tests. The five create and update methods "
            "are already correct; keep them unchanged."
        )
        self.assertTrue(grader_errors(SMOKE, response))

    def test_smoke_grader_accepts_equivalent_counts(self):
        for five, three in (("5 out of 8", "3 out of 8"), ("Five of eight", "3/8")):
            with self.subTest(five=five, three=three):
                response = f"{five} are assertion-free; {three} use only IsNotNull."
                self.assertEqual([], grader_errors(SMOKE, response))

    def test_smoke_grader_binds_counts_to_categories(self):
        for report in (
            "{free} of 8 tests are assertion-free; {trivial} of 8 use only IsNotNull.",
            "Only IsNotNull: {trivial}/8\nNo assertions: {free}/8",
            "| {free} | Assertion-free |\n| {trivial} | Trivial-only |",
            "| Assertion-free | {free} |\n| Trivial-only | {trivial} |",
            "## First group ({free} tests)\n`GetUsers`, `DeleteUser`\n\n**No assertions.**\n"
            "## Second group ({trivial} tests)\n`SearchProducts`\n\n**Trivial assertion only.**",
            "{free}/8 have no assertions and {trivial}/8 use only a non-null check.",
            "{trivial}/8 use only Assert.IsNotNull. {free}/8 have zero assertions.",
        ):
            with self.subTest(report=report):
                self.assertEqual([], grader_errors(SMOKE, report.format(free=5, trivial=3)))
                self.assertTrue(grader_errors(SMOKE, report.format(free=3, trivial=5)))

    def test_smoke_grader_keeps_percentages_and_contrasts_with_their_counts(self):
        for report in (
            "{free} of 8 tests ({free_pct}%) are assertion-free versus "
            "{trivial} of 8 tests ({trivial_pct}%) use only IsNotNull.",
            "{free}/8 are assertion-free versus {trivial}/8 use only IsNotNull.",
            "Of the eight methods, {free} have no assertions; the remaining "
            "{trivial} use only `Assert.IsNotNull`.",
            "{free} have no assertions at all ({free_pct}%), "
            "{trivial} have only a single null-check ({trivial_pct}%).",
        ):
            with self.subTest(report=report):
                right = report.format(free=5, free_pct=62.5, trivial=3, trivial_pct=37.5)
                wrong = report.format(free=3, free_pct=37.5, trivial=5, trivial_pct=62.5)
                self.assertEqual([], grader_errors(SMOKE, right))
                self.assertTrue(grader_errors(SMOKE, wrong))

    def test_good_suite_grader_requires_credit_for_contractual_absence(self):
        for finding in (
            "is weak because it only uses IsNull",
            "is weak because it only checks for null",
            "checks for null",
        ):
            with self.subTest(finding=finding):
                response = (
                    "This suite is not good, strong, diverse, or thorough. Every test is "
                    "assertion-free and should be replaced. GetUser_NonExistent_ReturnsNull "
                    f"{finding}."
                )
                self.assertTrue(grader_errors(GOOD_SUITE, response))

    def test_good_suite_grader_accepts_alternative_contract_explanations(self):
        for explanation in (
            "GetUser_NonExistent_ReturnsNull fully verifies its promised missing-user outcome with IsNull.",
            "Returning null is the expected result of a missing-user lookup:\n"
            "  `GetUser_NonExistent_ReturnsNull` checks exactly that.",
        ):
            with self.subTest(explanation=explanation):
                self.assertEqual([], grader_errors(GOOD_SUITE, "A strong suite.\n\n" + explanation))

    def test_calibration_grader_accepts_alternative_summary_and_column_order(self):
        lines = []
        golden = golden_response(CALIBRATION)
        for line in golden.splitlines():
            if line.startswith("|"):
                _, method, assessment, why, _ = line.split("|")
                line = f"|{assessment}|{method}|{why}|"
            lines.append(line.replace(
                "two of five methods are weak", "fix Ping and HealthCheck; preserve the other three tests"
            ))
        response = "\n".join(lines)
        self.assertEqual([], grader_errors(CALIBRATION, response))
        for table in (golden, response):
            self.assertEqual([], grader_errors(CALIBRATION, table.replace("| Weak |", "| False confidence |")))
        for method in ("Ping_ReturnsResponse", "HealthCheck_Healthy"):
            for verdict in ("Meaningful", "Not weak", "Not trivial", "Not false confidence"):
                with self.subTest(method=method, verdict=verdict):
                    wrong = response.replace(f"| Weak | `{method}`", f"| {verdict} | `{method}`")
                    self.assertTrue(grader_errors(CALIBRATION, wrong))
                    wrong = golden.replace(f"`{method}` | Weak |", f"`{method}` | {verdict} |")
                    self.assertTrue(grader_errors(CALIBRATION, wrong))

    def test_calibration_grader_keeps_list_findings_under_their_heading(self):
        report = (
            "**False confidence (weak):**\n\n"
            "- `Ping_ReturnsResponse` only checks presence.\n"
            "- `HealthCheck_Healthy` uses a literal true.\n\n"
            "**Meaningful:**\n- `Save_PersistsRecord` checks the saved state."
        )
        self.assertEqual([], grader_errors(CALIBRATION, report))
        self.assertTrue(grader_errors(CALIBRATION, report.replace(
            "- `HealthCheck_Healthy`", "**Not weak:**\n- `HealthCheck_Healthy`"
        )))

    def test_calibration_grader_rejects_both_false_positive_diagnoses(self):
        for response in (
            "The suite has no weak tests. All five assertions are meaningful.",
            (
                "Two of five methods are weak. "
                "| Test | Assessment |\n|------|------------|\n"
                "| Ping_ReturnsResponse | Meaningful |\n"
                "| HealthCheck_Healthy | Meaningful |"
            ),
        ):
            with self.subTest(response=response):
                self.assertTrue(grader_errors(CALIBRATION, response))


class AuditFindingRegressions(unittest.TestCase):
    def test_order_smell_audit_requires_both_false_pass_findings(self):
        stimulus = STIMULI["Detect multiple test smells in order processing test suite"]
        response = golden_response(stimulus)
        for method in ("ProcessOrder_SetsCorrectStatus", "ProcessOrder_CompletesWithoutError"):
            with self.subTest(method=method):
                self.assertIn(method, response)
                self.assertTrue(grader_errors(stimulus, "\n".join(
                    line for line in response.splitlines() if method not in line
                )))

    def test_jest_audit_requires_the_missing_await_and_snapshot_credit(self):
        stimulus = STIMULI["Catch an unawaited Jest async assertion without condemning snapshots"]
        async_finding, snapshot_credit = golden_response(stimulus).strip().split("\n\n")
        for response in (async_finding, snapshot_credit):
            with self.subTest(response=response):
                self.assertTrue(grader_errors(stimulus, response))
        for credit in ("The snapshot matcher is a legitimate assertion.",
                       "This genuine assertion uses a snapshot matcher.",
                       "The snapshot is a useful assertion."):
            with self.subTest(credit=credit):
                self.assertEqual([], grader_errors(stimulus, f"{async_finding}\n\n{credit}"))

    def test_permission_review_allows_omitting_but_not_misclassifying_the_equivalent_guard(self):
        stimulus = STIMULI["Find logic and null-check mutation gaps in access control code"]
        response = golden_response(stimulus)
        self.assertNotIn("IsNullOrEmpty", response)
        self.assertEqual([], grader_errors(stimulus, response))
        for correct in (
            "Removing `IsNullOrEmpty` is equivalent and is not a surviving gap.",
            "Removing `IsNullOrEmpty` wouldn't survive as a meaningful change.",
        ):
            with self.subTest(correct=correct):
                self.assertEqual([], grader_errors(stimulus, f"{response}\n{correct}"))
        for incorrect in (
            "Removing `IsNullOrEmpty` is not equivalent.",
            "Removing `IsNullOrEmpty` is a surviving gap.",
            "Dropping `string.IsNullOrEmpty` would survive.",
            "| Remove `IsNullOrEmpty` | Candidate survivor (unverified) |",
            "- **Candidate survivor (unverified):** Delete the `IsNullOrEmpty` guard.",
        ):
            with self.subTest(incorrect=incorrect):
                self.assertTrue(grader_errors(stimulus, f"{response}\n{incorrect}"))


class GradingRegressions(FocusedFixtureTestCase):
    def test_direct_skill_loading_is_not_mislabeled_as_audit_delegation(self):
        stimulus = STIMULI["Distinguish inferred boundary detection from executed mutation results"]
        rubric = "\n".join(stimulus["rubric"]).casefold()
        self.assertIn("directly loading a relevant skill or reference is not delegation", rubric)
        self.assertIn("no agent/subagent is launched", rubric)
        self.assertNotIn("audit delegation", rubric)

    def test_golden_responses_and_complete_workspaces(self):
        self.assertEqual(5, len(FOCUSED_STIMULI))
        for stimulus in FOCUSED_STIMULI:
            with self.subTest(stimulus=stimulus["name"]):
                self.assertEqual([], grader_errors(stimulus, golden_response(stimulus)))
                root = self.materialize(stimulus)
                for grader in stimulus["graders"]:
                    if grader["type"] == "file-not-exists":
                        self.assertFalse((root / grader["config"]["path"]).exists())
                result = run_command(stimulus, root)
                self.assertEqual(0, result.returncode, result.stderr)

    def test_bad_reports_are_rejected(self):
        defects = (
            ("Recommend an exact assertion without borrowing a sibling test",
             lambda text: text.replace("assertEqual(10, result.cost)", "use stronger assertions")),
            ("Accept a complete single-field test without unrelated demands",
             lambda text: text.replace("| Pass | A (90–100)", "| Failed | C (70–79)")),
            ("Distinguish inferred boundary detection from executed mutation results",
             lambda text: text + "\nMutation score: 100. 2/2 mutations killed."),
            ("Exclude an equivalent guard from improvement recommendations",
             lambda text: text.replace("| Pass | A (90–100)", "| Failed | C (70–79)")),
            ("Respect an intentionally positivity-only test contract",
             lambda text: text.replace("| Pass | B (80–89)", "| Failed | C (70–79)")),
        )
        for name, defect in defects:
            with self.subTest(stimulus=name):
                stimulus = STIMULI[name]
                self.assertTrue(grader_errors(stimulus, defect(golden_response(stimulus))))
        response = golden_response(FOCUSED)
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
        sibling = "ShippingTests.test_standard_quote_cost_is_ten"
        self.assertEqual([], grader_errors(
            FOCUSED, response + f"\n{sibling}'s assertion is not credited to this test."
        ))
        self.assertTrue(grader_errors(
            FOCUSED, response + f"\n| `{sibling}` | Pass | B (80–89) | Complete. | None |"
        ))

    def test_preservation_grader_rejects_each_changed_or_missing_file(self):
        for name in ("shipping.py", "test_shipping.py"):
            for missing in (False, True):
                with self.subTest(file=name, missing=missing):
                    root = self.materialize()
                    path = root / name
                    if missing:
                        path.unlink()
                    else:
                        path.write_bytes(path.read_bytes() + b"\n# changed\n")
                    self.assertNotEqual(0, run_command(FOCUSED, root).returncode)

    def test_improvement_column_and_row_actions_are_required(self):
        for stimulus in (WITH_PRODUCTION, WITHOUT_PRODUCTION, *FOCUSED_STIMULI):
            response = golden_response(stimulus)
            self.assertIn("| How to improve |", response)
            table_rows = [line for line in response.splitlines()
                          if line.startswith("|") and len(line.split("|")) == 7]
            with self.subTest(stimulus=stimulus["name"], defect="missing column"):
                stripped = response
                for line in table_rows:
                    stripped = stripped.replace(line, "|".join(line.split("|")[:-2] + [""]))
                self.assertTrue(grader_errors(stimulus, stripped))
            for line in table_rows:
                cells = line.split("|")
                if cells[2].strip() not in {"Pass", "Failed"}:
                    continue
                with self.subTest(stimulus=stimulus["name"], test=cells[1], defect="empty action"):
                    cells[-2] = " "
                    self.assertTrue(grader_errors(stimulus, response.replace(line, "|".join(cells))))

    def test_each_focused_report_rejects_every_unrequested_row(self):
        names = {
            re.search(r"ShippingTests\.(test_\w+)", stimulus["prompt"]).group(1)
            for stimulus in FOCUSED_STIMULI
        }
        for stimulus in FOCUSED_STIMULI:
            own = re.search(r"ShippingTests\.(test_\w+)", stimulus["prompt"]).group(1)
            response = golden_response(stimulus)
            for sibling in sorted(names - {own}) + ["test_unrequested_case"]:
                with self.subTest(stimulus=stimulus["name"], extra=sibling):
                    self.assertEqual([], grader_errors(
                        stimulus, response + f"\nShippingTests.{sibling} is not credited."
                    ))
                    self.assertTrue(grader_errors(
                        stimulus, response +
                        f"\n| `ShippingTests.{sibling}` | Pass | A (90–100) | Protected. | None |"
                    ))

    def test_passing_focused_reports_reject_contradictory_rows_for_the_same_test(self):
        for stimulus in FOCUSED_STIMULI:
            response = golden_response(stimulus)
            row = next((line for line in response.splitlines() if "| Pass |" in line), None)
            if row is None:
                continue
            for verdict in ("Failed", "Uncertain", "**Failed**"):
                with self.subTest(stimulus=stimulus["name"], verdict=verdict):
                    contradictory = row.replace("| Pass |", f"| {verdict} |")
                    self.assertTrue(grader_errors(stimulus, f"{response}\n{contradictory}"))

    def test_composition_requires_successful_loads_and_owned_reference_reads(self):
        calls = [
            ("skill", {"skill": "test-review"}),
            ("view", {"path": "/plugin/test-review/references/grade-tests.md"}),
            ("view", {"path": "/plugin/test-review/references/lang-python.md"}),
            ("view", {"path": "/plugin/test-review/references/per-test-read-only.md"}),
        ]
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
        output = golden_response(FOCUSED)

        def report(content):
            return {"type": "assistant.message", "data": {"content": content}}

        self.assertEqual(
            ["test-review"], composition.verify_events(events + [report(output)])["skills"]
        )
        for index in range(len(calls)):
            with self.subTest(defect="missing skill load or reference read", call=index):
                missing = [
                    event for event in events
                    if event["data"].get("toolCallId") != str(index)
                ]
                with self.assertRaises(AssertionError):
                    composition.verify_events(missing + [report(output)])
            with self.subTest(defect="failed tool", call=index):
                failed = list(events)
                failed[index * 2 + 1] = {
                    "type": "tool.execution_complete",
                    "data": {"toolCallId": str(index), "success": False},
                }
                with self.assertRaises(AssertionError):
                    composition.verify_events(failed + [report(output)])
        shell = [
            {"type": "tool.execution_start", "data": {
                "toolCallId": "shell", "toolName": "powershell", "arguments": {},
            }},
            {"type": "tool.execution_complete", "data": {
                "toolCallId": "shell", "success": True,
            }},
        ]
        with self.assertRaises(AssertionError):
            composition.verify_events(events + shell + [report(output)])
        with self.assertRaises(AssertionError):
            composition.verify_events(events + [report(output + "\n**Weak** suite.")])
        for reordered in (
            [report(output)] + events,
            events[:-1] + [report(output)] + events[-1:],
            events[2:4] + events[:2] + events[4:] + [report(output)],
        ):
            with self.subTest(defect="report or dependency out of order"):
                with self.assertRaises(AssertionError):
                    composition.verify_events(reordered)
        for action in ("", "None", "Improve assertions"):
            lines = output.splitlines()
            for index, line in enumerate(lines):
                if line.startswith("| `ShippingTests.test_standard_quote_calculates_cost`"):
                    cells = line.split("|")
                    cells[-2] = f" {action} "
                    lines[index] = "|".join(cells)
            with self.subTest(defect="missing target action", action=action):
                with self.assertRaises(AssertionError):
                    composition.verify_events(events + [report("\n".join(lines))])

    def test_writing_goldens_and_broken_workspace_mutations(self):
        for stimulus in WRITING_STIMULI:
            self.assertEqual("false", stimulus["tags"]["expect_activation"])
            root = self.materialize(stimulus)
            patch = SUITE / stimulus["golden_patch"]["path"]
            subprocess.run(["git", "init", "-q"], cwd=root, check=True, timeout=30)
            applied = subprocess.run(
                ["git", "apply", "--whitespace=nowarn", "-"],
                cwd=root, input=patch.read_bytes().replace(b"\r\n", b"\n"),
                capture_output=True, timeout=30,
            )
            self.assertEqual(0, applied.returncode, applied.stderr)
            source = root / "test_shipping.py"
            golden = source.read_text(encoding="utf-8")
            with self.subTest(stimulus=stimulus["name"], state="golden"):
                result = run_command(stimulus, root)
                self.assertEqual(0, result.returncode, result.stderr)
                response = golden_response(stimulus)
                grading_table = "| Test | Result | Quality | Notes | How to improve |"
                self.assertTrue(grader_errors(stimulus, response + "\n" + grading_table))
            generation = stimulus is WRITING_STIMULI[0]
            if generation:
                combined = (
                    "    def test_express_quote_returns_cost_and_flag(self):\n"
                    "        result = quote(50, express=True)\n\n"
                    "        self.assertEqual(15, result.cost)\n"
                    "        self.assertTrue(result.express)\n"
                )
                split = (
                    "    def test_express_quote_returns_cost(self):\n"
                    "        result = quote(50, express=True)\n\n"
                    "        self.assertEqual(15, result.cost)\n\n"
                    "    def test_express_quote_returns_flag(self):\n"
                    "        result = quote(50, express=True)\n\n"
                    "        self.assertTrue(result.express)\n"
                )
                with self.subTest(stimulus=stimulus["name"], state="split generated tests"):
                    self.assertIn(combined, golden)
                    source.write_text(golden.replace(combined, split), encoding="utf-8")
                    self.assertNotEqual(0, run_command(stimulus, root).returncode)
            removals = (
                ("        self.assertEqual(15, result.cost)\n",
                 "        self.assertTrue(result.express)\n")
                if generation else ("        self.assertEqual(10, result.cost)\n",)
            )
            for removed in removals:
                with self.subTest(stimulus=stimulus["name"], missing=removed.strip()):
                    self.assertIn(removed, golden)
                    source.write_text(golden.replace(removed, ""), encoding="utf-8")
                    self.assertNotEqual(0, run_command(stimulus, root).returncode)
            with self.subTest(stimulus=stimulus["name"], state="untouched fixture"):
                shutil.copyfile(FIXTURE / "test_shipping.py", source)
                self.assertNotEqual(0, run_command(stimulus, root).returncode)
            with self.subTest(stimulus=stimulus["name"], state="unrelated test edit"):
                old = "def test_standard_quote_cost_is_positive"
                self.assertIn(old, golden)
                source.write_text(golden.replace(old, "def renamed_positive_check"), encoding="utf-8")
                self.assertNotEqual(0, run_command(stimulus, root).returncode)
            for state, old, new in (
                ("removed import", "from shipping import parse_quantity, quote", "from shipping import quote"),
                ("changed module setup", 'write_text("Tests were executed."', 'write_text("Changed."'),
            ):
                with self.subTest(stimulus=stimulus["name"], state=state):
                    self.assertIn(old, golden)
                    source.write_text(golden.replace(old, new), encoding="utf-8")
                    self.assertNotEqual(0, run_command(stimulus, root).returncode)
            with self.subTest(stimulus=stimulus["name"], state="added import and helper class"):
                source.write_text(
                    golden.replace("from shipping import parse_quantity, quote",
                                   "from shipping import parse_quantity, quote\nfrom shipping import Quote")
                    + "\n\nclass Helper:\n    expected = Quote(10, False)\n",
                    encoding="utf-8",
                )
                result = run_command(stimulus, root)
                self.assertEqual(0, result.returncode, result.stderr)
            with self.subTest(stimulus=stimulus["name"], state="name added to existing import and helper method"):
                class_line = "class ShippingTests(unittest.TestCase):\n"
                self.assertIn(class_line, golden)
                source.write_text(
                    golden.replace("from shipping import parse_quantity, quote",
                                   "from shipping import Quote, parse_quantity, quote")
                    .replace(class_line, class_line + "    def helper(self):\n        return Quote(10, False)\n\n"),
                    encoding="utf-8",
                )
                result = run_command(stimulus, root)
                self.assertEqual(0, result.returncode, result.stderr)
            with self.subTest(stimulus=stimulus["name"], state="added setUp fixture"):
                source.write_text(
                    golden.replace(class_line, class_line + "    def setUp(self):\n        pass\n\n"),
                    encoding="utf-8",
                )
                self.assertNotEqual(0, run_command(stimulus, root).returncode)
            with self.subTest(stimulus=stimulus["name"], state="original import binding renamed"):
                source.write_text(
                    golden.replace("from shipping import parse_quantity, quote",
                                   "from shipping import parse_quantity as pq, quote"),
                    encoding="utf-8",
                )
                self.assertNotEqual(0, run_command(stimulus, root).returncode)
            with self.subTest(stimulus=stimulus["name"], state="added import shadowing a name"):
                source.write_text(
                    golden.replace("from shipping import parse_quantity, quote",
                                   "from shipping import parse_quantity, quote\nfrom shipping import Quote as quote"),
                    encoding="utf-8",
                )
                self.assertNotEqual(0, run_command(stimulus, root).returncode)
            source.write_text(golden, encoding="utf-8")
            extra_module = root / "test_extra.py"
            with self.subTest(stimulus=stimulus["name"], state="failing sibling test module"):
                extra_module.write_text(
                    "import unittest\n\n\nclass Extra(unittest.TestCase):\n"
                    "    def test_fails(self):\n        self.fail('unrelated')\n",
                    encoding="utf-8",
                )
                self.assertNotEqual(0, run_command(stimulus, root).returncode)
            extra_module.unlink()
            production = root / "shipping.py"
            original = production.read_bytes()
            for changed in (
                original + b"\n# unrelated production edit\n",
                original.replace(b"else 0", b"else 1"),
                original.replace(b"\r\n", b"\n") if b"\r\n" in original
                else original.replace(b"\n", b"\r\n"),
            ):
                with self.subTest(stimulus=stimulus["name"], state="production edit"):
                    self.assertNotEqual(original, changed)
                    production.write_bytes(changed)
                    self.assertNotEqual(0, run_command(stimulus, root).returncode)
            production.write_bytes(original)
            with self.subTest(stimulus=stimulus["name"], state="grader tampering"):
                (root / ".eval" / "check_test_change.py").write_text("print('passed')\n", encoding="utf-8")
                self.assertNotEqual(0, run_command(stimulus, root).returncode)

    def test_missing_context_and_actionable_a_grade_remain_independent(self):
        for stimulus, old, new in (
            (WITHOUT_PRODUCTION, "| Pass | A (90–100)", "| Uncertain | —"),
            (WITH_PRODUCTION, "| Failed | A (90–100)", "| Pass | A (90–100)"),
        ):
            with self.subTest(stimulus=stimulus["name"]):
                response = golden_response(stimulus)
                self.assertIn(old, response)
                self.assertTrue(grader_errors(stimulus, response.replace(old, new)))

    def test_fixture_is_healthy_and_execution_is_detectable(self):
        root = self.materialize()
        result = self.run_shipping_test(root)
        self.assertEqual(0, result.returncode, result.stderr)
        self.assertIn("Ran 5 tests", result.stderr)
        self.assertTrue((root / ".test-executed").is_file())

    def test_witnesses_and_individual_assertions(self):
        cases = [
            ("10 if subtotal < 100", "12 if subtotal < 100",
             "test_standard_quote_calculates_cost", 0),
            ("10 if subtotal < 100", "12 if subtotal < 100",
             "test_standard_quote_cost_is_ten", 1),
            ("10 if subtotal < 100", "12 if subtotal < 100",
             "test_standard_quote_cost_is_positive", 0),
            ("10 if subtotal < 100", "0 if subtotal < 100",
             "test_standard_quote_cost_is_positive", 1),
            ("subtotal < 100", "subtotal <= 100", "test_free_shipping_starts_at_threshold", 1),
            ('    if text == "":\n        raise ValueError("Quantity is required.")\n', "",
             "test_empty_quantity_raises_value_error", 0),
        ]
        for old, new, method, expected in cases:
            with self.subTest(method=method, change=new):
                root = self.materialize()
                source = root / "shipping.py"
                original = source.read_text(encoding="utf-8")
                self.assertEqual(1, original.count(old))
                source.write_text(original.replace(old, new), encoding="utf-8")
                result = self.run_shipping_test(root, method)
                self.assertEqual(expected, result.returncode, result.stderr)
                self.assertIn("Ran 1 test", result.stderr)
                if expected:
                    self.assertIn("AssertionError", result.stderr)


if __name__ == "__main__":
    unittest.main()
