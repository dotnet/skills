import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

if __package__:
    from . import health_actions_inventory as inventory
else:
    import health_actions_inventory as inventory


NOW = datetime(2026, 12, 15, 3, 0, tzinfo=timezone.utc)


def run(run_id, hours, conclusion="success", branch="main", event="schedule",
        path=inventory.EVALUATION_PATH, name="Evaluation", status="completed"):
    created = NOW - timedelta(hours=hours)
    return {
        "id": run_id, "name": name, "path": path, "run_attempt": 2, "head_branch": branch,
        "event": event, "status": status, "conclusion": conclusion,
        "created_at": created.isoformat(), "run_started_at": created.isoformat(),
        "updated_at": (created + timedelta(minutes=45)).isoformat(),
    }


class FixtureApi:
    def __init__(self, repo=None, evaluation=None, jobs=None):
        self.repo = repo or []
        self.evaluation = evaluation or []
        self.jobs = jobs or {}
        self.calls = []

    def __call__(self, endpoint):
        url = urlsplit(endpoint)
        params = parse_qs(url.query)
        page = int(params["page"][0])
        self.calls.append((url.path, page))
        if "/attempts/" in url.path:
            run_id, _, attempt, _ = url.path.split("/")[-4:]
            if attempt != "2":
                raise AssertionError("must read the specific observed attempt")
            return self.jobs[int(run_id)][page]
        start, end = map(inventory.timestamp, params["created"][0].split(".."))
        rows = self.evaluation if "/workflows/" in url.path else self.repo
        matching = [row for row in rows if start <= inventory.timestamp(row["created_at"]) <= end]
        offset = (page - 1) * inventory.PAGE_SIZE
        return {"total_count": len(matching), "workflow_runs": matching[offset:offset + inventory.PAGE_SIZE]}


def publication_scopes():
    def failed_job(job_id, name, step):
        return {"id": job_id, "name": name, "conclusion": "failure",
                "steps": [{"name": step, "conclusion": "failure"}]}

    api = FixtureApi(
        repo=[
            run(9, 1, "failure", name="pr-checklist", path=".github/workflows/pr-checklist.yml"),
            run(8, 2, "failure", name="DevOps Health — Groom Dashboard",
                path=".github/workflows/devops-health-groom.lock.yml"),
        ],
        jobs={
            9: {1: {"total_count": 2, "jobs": [
                failed_job(91, "pr-checklist / update (12, 1036)", "Update checklist comment"),
                failed_job(92, "pr-checklist / update (13, 1037)", "Update checklist comment"),
            ]}},
            8: {1: {"total_count": 1, "jobs": [
                failed_job(81, "Groom", "Refresh, then publish"),
            ]}},
        },
    )
    return inventory.collect(api, "dotnet/skills", NOW)["scopes"]


class HealthActionsInventoryTests(unittest.TestCase):
    @patch.object(inventory, "PAGE_SIZE", 1)
    @patch.object(inventory, "FILTERED_RESULT_LIMIT", 3)
    def test_paginates_and_partitions_capped_out_of_order_results_at_cutoff(self):
        api = FixtureApi(evaluation=[
            run(9, -1), run(7, 24), run(6, 24, "cancelled"),
            run(8, 2, "failure", "feature", "pull_request"), run(5, 25),
        ])
        api.jobs[8] = {1: {"total_count": 0, "jobs": []}}
        scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
        p5 = scopes["P5"]["data"]
        self.assertEqual(p5["total"], 3)
        self.assertEqual(p5["failure_rate"], 0.5)
        self.assertEqual(p5["bucket"], "critical")
        self.assertEqual(p5["by_event"], {"pull_request": 1})
        self.assertEqual(p5["failed_urls"], ["https://github.com/dotnet/skills/actions/runs/8"])
        self.assertEqual(p5["finding"], {
            "fingerprint": "pipeline:evaluation:failure-rate:critical",
            "severity": "critical", "url": p5["failed_urls"][0],
        })
        self.assertEqual(scopes["P6"]["data"]["cancellation_rate"], 0.5)
        self.assertEqual(scopes["U2"]["data"]["count"], 3)

    @patch.object(inventory, "PAGE_SIZE", 1)
    @patch.object(inventory, "MAX_PAGES", 1)
    def test_unavailable_depends_on_cutoff_and_does_not_replace_p5(self):
        api = FixtureApi(
            repo=[run(9, 2), run(8, 25)],
            evaluation=[run(9, 3), run(8, 4)],
        )
        scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
        self.assertEqual(scopes["P5"]["status"], "unavailable")
        self.assertNotIn("data", scopes["P5"])
        self.assertEqual(scopes["U2"]["status"], "unavailable")
        self.assertEqual(scopes["P3"]["status"], "unavailable")
        self.assertEqual(scopes["P4"]["status"], "unavailable")
        self.assertEqual(scopes["P1-evaluation"]["data"], [])
        self.assertEqual(scopes["P1-other"]["data"], [])
        self.assertEqual(scopes["P6"]["data"]["total"], 1)
        self.assertEqual(scopes["U1"]["data"]["hours"], 0.75)

    def test_recovery_and_no_sample_are_distinct(self):
        api = FixtureApi(evaluation=[run(4, 1, "cancelled"), run(3, 2)])
        p5 = inventory.collect(api, "dotnet/skills", NOW)["scopes"]["P5"]
        self.assertEqual(p5["status"], "complete")
        self.assertEqual(p5["data"]["failure_rate"], 0)
        self.assertIsNone(p5["data"]["bucket"])
        self.assertIsNone(p5["data"]["finding"])
        api.evaluation.pop()
        p5 = inventory.collect(api, "dotnet/skills", NOW)["scopes"]["P5"]
        self.assertEqual(p5["status"], "unavailable")

    def test_unfinished_evaluation_runs_do_not_dilute_completed_run_rates(self):
        api = FixtureApi(evaluation=[
            run(6, 1, None, status="queued"),
            run(5, 2, None, status="in_progress"),
            run(4, 3, "cancelled"),
            run(3, 4, "failure", "feature", "pull_request"),
        ])
        api.jobs[3] = {1: {"total_count": 0, "jobs": []}}
        scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
        self.assertEqual(scopes["P5"]["data"]["total"], 2)
        self.assertEqual(scopes["P5"]["data"]["non_success_rate"], 1)
        self.assertEqual(scopes["P6"]["data"]["total"], 1)
        self.assertEqual(scopes["P6"]["data"]["bucket"], "critical")
        self.assertEqual(scopes["P6"]["data"]["finding"], {
            "fingerprint": "pipeline:evaluation:schedule-cancellation:critical",
            "severity": "critical", "url": "https://github.com/dotnet/skills/actions/runs/4",
        })
        self.assertEqual(scopes["U2"]["data"]["count"], 4)

    @patch.object(inventory, "PAGE_SIZE", 2)
    def test_job_attempt_pages_and_incomplete_job_scope(self):
        api = FixtureApi(
            repo=[run(9, 2, "failure", path=".github/workflows/other.yml"),
                  run(8, 3, "cancelled"), run(7, 25)],
            jobs={
                9: {1: {"total_count": 3, "jobs": [
                    {"id": 12, "conclusion": "success"}, {"id": 13, "conclusion": "success"},
                ]}, 2: {"total_count": 3, "jobs": [
                    {"id": 14, "name": "evaluate", "conclusion": "failure",
                     "steps": [{"name": "grade", "conclusion": "failure"}]},
                ]}},
                8: {1: {"total_count": 1, "jobs": [
                    {"id": 15, "name": "queued", "conclusion": "cancelled", "started_at": None},
                ]}},
            },
        )
        scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
        self.assertEqual(scopes["P1-other"]["data"][0]["step"], "grade")
        self.assertEqual(scopes["P2"]["data"][0]["job"], "workflow")
        self.assertEqual(scopes["P4"]["data"]["failure_rate"], 0.5)
        api.jobs[9][2]["jobs"] = []
        scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
        self.assertEqual(scopes["P1-other"]["status"], "unavailable")
        self.assertEqual(scopes["P1-evaluation"]["data"], [])
        self.assertEqual(scopes["P2"]["status"], "complete")
        self.assertEqual(scopes["P4"]["status"], "complete")

    def test_job_api_failure_preserves_run_level_signal(self):
        def api(endpoint):
            if "/attempts/" in endpoint:
                raise inventory.Unavailable("job API failure")
            return fixture(endpoint)

        fixture = FixtureApi(evaluation=[run(9, 2, "failure")])
        p5 = inventory.collect(api, "dotnet/skills", NOW)["scopes"]["P5"]
        self.assertEqual(p5["status"], "complete")
        self.assertEqual(p5["data"]["bucket"], "critical")
        self.assertIsNone(p5["data"]["common_failed_jobs"])

    def test_invalid_workflow_identity_does_not_abort_other_scopes(self):
        for path in (None, "", ".github/workflows/"):
            with self.subTest(path=path):
                api = FixtureApi(
                    repo=[run(9, 2, "failure", path=path, name="Other")],
                    evaluation=[run(8, 3)],
                    jobs={9: {1: {"total_count": 1, "jobs": [
                        {"id": 10, "name": "build", "conclusion": "failure",
                         "steps": [{"name": "compile", "conclusion": "failure"}]},
                    ]}}},
                )
                scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
                for scope in ("P1-other", "P4"):
                    self.assertEqual(scopes[scope], {
                        "status": "unavailable", "reason": "workflow path unavailable"})
                self.assertEqual(scopes["P1-evaluation"]["data"], [])
                self.assertEqual(scopes["P5"]["data"]["failure_rate"], 0)
                self.assertEqual(scopes["U1"]["data"]["hours"], 0.75)

    def test_workflow_identity_uses_stable_path_not_dynamic_run_name(self):
        investigate = ".github/workflows/devops-health-investigate.lock.yml"
        review = "dynamic/copilot-pull-request-reviewer/copilot-pull-request-reviewer"
        api = FixtureApi(
            repo=[
                run(9, 1, "failure", path=investigate,
                    name="DevOps Health Investigation — hc-2026-12-18-50215024785-2"),
                run(8, 2, "failure", path=investigate + "@refs/heads/main",
                    name="DevOps Health Investigation — hc-2026-12-18-50215024785-1"),
                run(7, 3, "failure", path=review, name="Copilot code review"),
                run(6, 4, path=".github/workflows/pr-triage.yml", name="Triage PR #1480"),
                run(5, 5, path=".github/workflows/pr-triage.yml", name="Triage PR #1489"),
                # Paths that collapse under stems, slugging, or the noise alias stay distinct.
                run(4, 6, path="dynamic/agents/copilot-pull-request-reviewer", name="Copilot"),
                run(3, 7, path=".github/workflows/pr-triage.lock.yml", name="Triage"),
                run(2, 8, "failure", path=".github/workflows/copilot-code-review.yml", name="Review"),
                run(1, 9, path=".github/workflows/pr-triage.yaml", name="Triage"),
                run(10, 10, "failure", path=".github/workflows/_pr-triage.yml", name="Triage"),
                run(11, 11, "failure", path=".github/workflows/pr-triage.yml", name="Triage"),
                run(12, 12, "failure", path=".github/workflows/copilot-code-review", name="Review"),
                run(13, 13, "failure", path=".github/workflows/evaluation", name="Evaluation"),
            ],
            jobs={
                run_id: {1: {"total_count": 1, "jobs": [
                    {"id": run_id * 10, "name": "agent", "conclusion": "failure",
                     "steps": [{"name": "Execute", "conclusion": "failure"}]},
                ]}}
                for run_id in (9, 8, 7, 2, 10, 11, 12, 13)
            },
        )
        scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
        findings = {f["fingerprint"]: f for f in scopes["P1-other"]["data"]}
        review_fp = "pipeline:copilot-code-review:agent:execute:failure"
        investigate_fp = "pipeline:devops-health-investigate.lock.yml:agent:execute:failure"
        self.assertEqual(len(findings), 7)
        self.assertEqual(findings[review_fp]["severity"], "info")
        # Only the canonical paths may use identities that publishers treat specially.
        for fingerprint, finding in findings.items():
            if fingerprint != review_fp:
                self.assertFalse(fingerprint.startswith("pipeline:copilot-code-review"), fingerprint)
                self.assertFalse(fingerprint.startswith("pipeline:evaluation:"), fingerprint)
                self.assertEqual(finding["severity"], "warning")
        self.assertIn("pipeline:pr-triage.yml:agent:execute:failure", findings)
        self.assertEqual(findings[investigate_fp]["url"],
                         "https://github.com/dotnet/skills/actions/runs/9")
        by_workflow = scopes["P4"]["data"]["by_workflow"]
        self.assertEqual(len(by_workflow), 10)
        self.assertEqual(by_workflow["devops-health-investigate.lock.yml"], {"failure": 2})
        self.assertEqual(by_workflow["copilot-code-review"], {"failure": 1})
        self.assertEqual(by_workflow["pr-triage.yml"], {"success": 2, "failure": 1})
        self.assertEqual(by_workflow["pr-triage.yaml"], {"success": 1})
        self.assertEqual(by_workflow["dynamic/agents/copilot-pull-request-reviewer"],
                         {"success": 1})

    def test_repo_scopes_use_stable_evaluation_identity(self):
        api = FixtureApi(
            repo=[
                run(9, 1, "cancelled", name="schedule: default"),
                run(8, 2, "timed_out", name="Evaluate PR #123 @ abc",
                    path=inventory.EVALUATION_PATH + "@refs/heads/main"),
                run(7, 3, name="schedule: default"),
                run(6, 4, name="Evaluate PR #123 @ abc"),
            ],
            jobs={
                9: {1: {"total_count": 1, "jobs": [
                    {"id": 10, "name": "evaluate", "conclusion": "cancelled", "started_at": "started"},
                ]}},
                8: {1: {"total_count": 1, "jobs": [
                    {"id": 11, "name": "evaluate", "conclusion": "timed_out"},
                ]}},
            },
        )
        scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
        self.assertEqual(scopes["P2"]["data"], [{
            "fingerprint": "pipeline:evaluation:evaluate:timeout", "severity": "warning",
            "workflow": "evaluation", "job": "evaluate", "step": None,
            "conclusion": "cancelled", "url": "https://github.com/dotnet/skills/actions/runs/9",
        }])
        self.assertEqual(scopes["P4"]["data"]["by_workflow"], {"evaluation": {"success": 2}})

    def test_evaluation_step_scope_does_not_depend_on_repository_inventory(self):
        fixture = FixtureApi(
            evaluation=[
                run(9, 2, "failure", name="schedule: default"),
                run(8, 3), run(7, 4), run(6, 5), run(5, 6), run(4, 7), run(3, 8),
            ],
            jobs={9: {1: {"total_count": 1, "jobs": [
                {"id": 10, "name": "evaluate", "conclusion": "failure",
                 "steps": [{"name": "grade", "conclusion": "failure"}]},
            ]}}},
        )

        def api(endpoint):
            if urlsplit(endpoint).path.endswith("/actions/runs"):
                raise inventory.Unavailable("repository inventory unavailable")
            return fixture(endpoint)

        scopes = inventory.collect(api, "dotnet/skills", NOW)["scopes"]
        self.assertEqual(scopes["P1-other"]["status"], "unavailable")
        self.assertEqual(scopes["P1-evaluation"]["data"], [{
            "fingerprint": "pipeline:evaluation:evaluate:grade:failure", "severity": "critical",
            "workflow": "evaluation", "job": "evaluate", "step": "grade",
            "conclusion": "failure", "url": "https://github.com/dotnet/skills/actions/runs/9",
        }])
        self.assertIsNone(scopes["P5"]["data"]["bucket"])

    @patch.object(inventory, "PAGE_SIZE", 1)
    def test_duplicate_run_page_never_publishes_partial_p5(self):
        fixture = FixtureApi(evaluation=[run(9, 2, "failure"), run(8, 3)])

        def api(endpoint):
            if "/workflows/" in endpoint:
                endpoint = endpoint.replace("page=2", "page=1")
            return fixture(endpoint)

        p5 = inventory.collect(api, "dotnet/skills", NOW)["scopes"]["P5"]
        self.assertEqual(p5["status"], "unavailable")
        self.assertNotIn("data", p5)


if __name__ == "__main__":
    unittest.main()
