#!/usr/bin/env python3
"""Exercise workflow discovery and dispatch through the real PowerShell scripts."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

import yaml

if __package__:
    from .test_token_failover import BASH
else:
    from test_token_failover import BASH

REPO_ROOT = Path(__file__).resolve().parents[2]


def normalized_output(result):
    output = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", result.stdout + result.stderr)
    output = re.sub(r"(?m)^\s*\|\s?", "", output)
    return " ".join(output.split())


class WorkflowTargetsTests(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory(prefix="workflow-targets-")
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        scripts = self.root / "eng" / "evaluation"
        scripts.mkdir(parents=True)
        for name in (
            "change-classification.ps1",
            "path-safety.ps1",
            "workflow-targets.ps1",
            "find-targets.ps1",
        ):
            shutil.copy2(REPO_ROOT / "eng" / "evaluation" / name, scripts / name)
        (self.root / "plugins").mkdir()
        for package in ("alpha", "beta"):
            source = self.root / "agentic-workflows" / package
            source.mkdir(parents=True)
            (source / "aw.yml").write_text("includes: [workflows/main.md]\n", encoding="utf-8")
            tests = self.root / "tests" / "agentic-workflows" / package
            tests.mkdir(parents=True)
            (tests / "eval.yaml").write_text("name: fixture\nstimuli: []\n", encoding="utf-8")
        workflow = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "evaluation-run.yml").read_text(encoding="utf-8"))
        self.dispatch = next(step["run"] for step in workflow["jobs"]["prepare"]["steps"]
                             if step.get("id") == "build")
        self.matrix_validation = next(step["run"] for step in workflow["jobs"]["vally-evaluate"]["steps"]
                                      if step.get("name") == "Validate matrix entry")
        self.vally_run = next(step["run"] for step in workflow["jobs"]["vally-evaluate"]["steps"]
                              if step.get("name") == "Run vally evaluations")
        self.output = self.root / "output.txt"

    def run_script(self, script, **environment):
        self.output.unlink(missing_ok=True)
        env = dict(os.environ, GITHUB_OUTPUT=str(self.output), **environment)
        return subprocess.run(
            ["pwsh", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
            cwd=self.root, env=env, text=True, capture_output=True, timeout=30)

    def entries(self):
        lines = self.output.read_text(encoding="utf-8").splitlines()
        return json.loads(next(line.removeprefix("entries=") for line in lines if line.startswith("entries=")))

    def git(self, *args):
        result = subprocess.run(["git", *args], cwd=self.root, text=True, capture_output=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return result.stdout.strip()

    def commit_fixture(self, message):
        self.git("add", ".")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "--quiet", "-m", message)
        return self.git("rev-parse", "HEAD")

    def create_plugin_fixture(self, plugin="demo", skill_name="sample"):
        manifest = self.root / "plugins" / plugin / "plugin.json"
        skill = self.root / "plugins" / plugin / "skills" / skill_name / "SKILL.md"
        evaluation = self.root / "tests" / plugin / skill_name / "eval.yaml"
        manifest.parent.mkdir(parents=True)
        skill.parent.mkdir(parents=True)
        evaluation.parent.mkdir(parents=True)
        manifest.write_text(
            f'{{"name":"{plugin}","version":"1.0.0","skills":["./skills/"]}}\n',
            encoding="utf-8",
        )
        skill.write_text(
            f"---\nname: {skill_name}\ndescription: Sample.\n---\nSample.\n",
            encoding="utf-8",
        )
        evaluation.write_text(
            f"name: {skill_name}\nstimuli: []\n",
            encoding="utf-8",
        )
        return manifest

    def create_agent_fixture(
        self, manifest_content=None, plugin="demo", agent_name="router"
    ):
        agent = (
            self.root
            / "plugins"
            / plugin
            / "agents"
            / f"{agent_name}.agent.md"
        )
        evaluation = (
            self.root / "tests" / plugin / f"agent.{agent_name}" / "eval.yaml"
        )
        agent.parent.mkdir(parents=True)
        evaluation.parent.mkdir(parents=True)
        agent.write_text(
            f"---\nname: {agent_name}\ndescription: Route work.\n---\nRoute work.\n",
            encoding="utf-8",
        )
        evaluation.write_text(
            f"name: {agent_name}\nstimuli: []\n",
            encoding="utf-8",
        )
        if manifest_content is not None:
            manifest = self.root / "plugins" / plugin / "plugin.json"
            manifest.write_text(manifest_content, encoding="utf-8")
        return agent

    def test_manual_collection_and_single_package_dispatch(self):
        for selected, count in (("", 2), ("alpha", 1)):
            with self.subTest(selected=selected):
                result = self.run_script(self.dispatch, PLUGIN="agentic-workflows", SKILL=selected)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                entries = self.entries()
                self.assertEqual(len(entries), count)
                for entry in entries:
                    self.assertEqual(entry["target_kind"], "workflow")
                    self.assertEqual(entry["plugin"], "agentic-workflows")
                    package = entry["package_path"].split("/")[1]
                    self.assertEqual(entry["eval_path"], f"tests/agentic-workflows/{package}/eval.yaml")

    def test_scheduled_discovery_includes_workflows_in_model_matrix(self):
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            EVAL_EVENT_NAME="schedule", GATE_PR_NUMBER="", INPUT_PLUGIN="")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        entries = self.entries()
        self.assertEqual(len(entries), 4)
        self.assertEqual({entry["target_kind"] for entry in entries}, {"workflow"})
        self.assertTrue(all(entry.get("model") and entry.get("judge") for entry in entries))

    def test_manual_top_level_discovery_accepts_workflow_collection(self):
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            EVAL_EVENT_NAME="workflow_dispatch", GATE_PR_NUMBER="", INPUT_PLUGIN="agentic-workflows")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(len(self.entries()), 4)

    def test_manual_fusion_selects_only_skills_with_haiku_judge(self):
        self.create_plugin_fixture()
        self.create_agent_fixture(
            manifest_content='{"name":"demo","version":"1.0.0","skills":["./skills/"],"agents":["./agents/router.agent.md"]}')
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            EVAL_EVENT_NAME="workflow_dispatch", GATE_PR_NUMBER="",
            INPUT_PLUGIN="demo", MATRIX_PROFILE_INPUT="fusion")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        entries = self.entries()
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["target_kind"], "skill")
        self.assertEqual(entries[0]["model"], "auto")
        self.assertEqual(entries[0]["judge"], "claude-haiku-4.5")
        self.assertIn("excluding", result.stdout)

    def test_fusion_probe_is_copied_into_the_trusted_tool_directory(self):
        source = (REPO_ROOT / ".github" / "workflows" / "evaluation-run.yml").read_text(encoding="utf-8")
        self.assertIn(
            '"$RUNNER_TEMP/trusted-validator-src/eng/evaluation-tools/probe-fusion.mjs" \\',
            source)
        self.assertTrue((REPO_ROOT / "eng" / "evaluation-tools" / "probe-fusion.mjs").is_file())

    def test_fusion_remaining_excludes_priority_plugins(self):
        for plugin in ("dotnet", "dotnet-msbuild", "dotnet-test", "demo"):
            self.create_plugin_fixture(plugin=plugin)
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            EVAL_EVENT_NAME="workflow_dispatch", GATE_PR_NUMBER="",
            INPUT_PLUGIN="", MATRIX_PROFILE_INPUT="fusion-remaining")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual({entry["plugin"] for entry in self.entries()}, {"demo"})
        self.assertTrue(all(entry["model"] == "auto" for entry in self.entries()))
        lines = self.output.read_text(encoding="utf-8").splitlines()
        plugins = json.loads(next(line.removeprefix("plugins=") for line in lines
                                  if line.startswith("plugins=")))
        self.assertEqual(plugins, ["demo"])

    def test_fusion_remaining_rejects_an_ambiguous_plugin_selection(self):
        self.create_plugin_fixture()
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            EVAL_EVENT_NAME="workflow_dispatch", GATE_PR_NUMBER="",
            INPUT_PLUGIN="demo", MATRIX_PROFILE_INPUT="fusion-remaining")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("requires an empty plugin input", result.stdout + result.stderr)

    def test_fusion_profile_cannot_change_scheduled_models(self):
        self.create_plugin_fixture()
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            EVAL_EVENT_NAME="schedule", EVAL_SCHEDULE="0 7 * * 4",
            GATE_PR_NUMBER="", INPUT_PLUGIN="", MATRIX_PROFILE_INPUT="fusion")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            {entry["model"] for entry in self.entries()},
            {"gpt-6.1-sol", "gpt-6.1-terra"})

    def test_manual_default_profile_excludes_fusion(self):
        self.create_plugin_fixture()
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            EVAL_EVENT_NAME="workflow_dispatch", GATE_PR_NUMBER="", INPUT_PLUGIN="demo")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            {entry["model"] for entry in self.entries()},
            {"claude-sonnet-5.5", "gpt-6-luna"})

    def test_scheduled_default_profile_adds_fusion_to_skills_only_with_haiku_judge(self):
        self.create_plugin_fixture()
        self.create_agent_fixture(
            manifest_content='{"name":"demo","version":"1.0.0","skills":["./skills/"],"agents":["./agents/router.agent.md"]}')
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            EVAL_EVENT_NAME="schedule", EVAL_SCHEDULE="0 7 * * 1,3,5",
            GATE_PR_NUMBER="", INPUT_PLUGIN="")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        pairs = {(entry["target_kind"], entry["model"], entry["judge"]) for entry in self.entries()}
        self.assertEqual(pairs, {
            ("skill", "claude-sonnet-5.5", "gpt-6.1-terra"),
            ("skill", "gpt-6-luna", "claude-haiku-4.5"),
            ("skill", "auto", "claude-haiku-4.5"),
            ("agent", "claude-sonnet-5.5", "gpt-6.1-terra"),
            ("agent", "gpt-6-luna", "claude-haiku-4.5"),
            ("workflow", "claude-sonnet-5.5", "gpt-6.1-terra"),
            ("workflow", "gpt-6-luna", "claude-haiku-4.5"),
        })
        self.assertIn("Fusion (auto) supports the Vally skill lane only", result.stdout)

    def test_pr_package_resource_change_selects_only_its_package_and_cleans_worktree(self):
        def git(*args):
            result = subprocess.run(["git", *args], cwd=self.root, text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            return result.stdout.strip()

        git("init", "--quiet")
        git("add", ".")
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Fixture base")
        base = git("rev-parse", "HEAD")
        resource = self.root / "agentic-workflows" / "alpha" / "workflows" / "helper.json"
        resource.parent.mkdir()
        resource.write_text("{}\n", encoding="utf-8")
        git("add", ".")
        git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Change package resource")
        head = git("rev-parse", "HEAD")
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1", GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base, GATE_HEAD_SHA=head, EVAL_EVENT_NAME="workflow_dispatch", INPUT_PLUGIN="")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual({entry["package_path"] for entry in self.entries()}, {"agentic-workflows/alpha/aw.yml"})
        self.assertEqual(git("worktree", "list", "--porcelain").count("worktree "), 1)

    def test_pr_deleted_package_resource_still_selects_its_package(self):
        self.git("init", "--quiet")
        resource = self.root / "agentic-workflows" / "alpha" / "workflows" / "helper.json"
        resource.parent.mkdir()
        resource.write_text("{}\n", encoding="utf-8")
        base = self.commit_fixture("Fixture base")
        resource.unlink()
        head = self.commit_fixture("Delete package resource")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(
            {entry["package_path"] for entry in self.entries()},
            {"agentic-workflows/alpha/aw.yml"},
        )

    def test_pr_deleted_workflow_package_is_not_selected(self):
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        shutil.rmtree(self.root / "agentic-workflows" / "beta")
        shutil.rmtree(self.root / "tests" / "agentic-workflows" / "beta")
        head = self.commit_fixture("Delete beta")
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1", GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base, GATE_HEAD_SHA=head, EVAL_EVENT_NAME="workflow_dispatch", INPUT_PLUGIN="")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.entries(), [])

    def test_pr_deleted_workflow_manifest_from_surviving_package_fails_closed(self):
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        (self.root / "agentic-workflows" / "alpha" / "aw.yml").unlink()
        head = self.commit_fixture("Delete workflow manifest")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("has no aw.yml", normalized_output(result))

    def test_pr_deleted_workflow_eval_from_surviving_package_fails_closed(self):
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        (self.root / "tests" / "agentic-workflows" / "alpha" / "eval.yaml").unlink()
        head = self.commit_fixture("Delete workflow evaluation")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("has no eval.yaml", normalized_output(result))

    def test_pr_deleted_skill_helper_still_selects_its_skill(self):
        self.create_plugin_fixture()
        self.git("init", "--quiet")
        helper = (
            self.root
            / "plugins"
            / "demo"
            / "skills"
            / "sample"
            / "references"
            / "helper.md"
        )
        helper.parent.mkdir()
        helper.write_text("Shared helper.\n", encoding="utf-8")
        base = self.commit_fixture("Fixture base")
        helper.unlink()
        head = self.commit_fixture("Delete skill helper")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        entries = self.entries()
        self.assertTrue(entries)
        self.assertEqual({entry["plugin"] for entry in entries}, {"demo"})
        self.assertEqual({entry["target_kind"] for entry in entries}, {"skill"})
        self.assertEqual(
            {entry["skills_path"] for entry in entries},
            {"plugins/demo/skills/sample"},
        )

    def test_pr_deleted_shared_workflow_input_still_selects_all_packages(self):
        self.git("init", "--quiet")
        shared = self.root / "tests" / "agentic-workflows" / "test_graders.py"
        shared.write_text("Shared fixture.\n", encoding="utf-8")
        base = self.commit_fixture("Fixture base")
        shared.unlink()
        head = self.commit_fixture("Delete shared workflow input")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        entries = self.entries()
        self.assertEqual(len(entries), 4)
        self.assertEqual(
            {entry["package_path"] for entry in entries},
            {"agentic-workflows/alpha/aw.yml", "agentic-workflows/beta/aw.yml"},
        )

    def test_pr_status_deletions_from_surviving_targets_require_evaluation(self):
        workflow = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "evaluation.yml").read_text(
                encoding="utf-8"
            )
        )
        status_scripts = [
            next(
                step["run"]
                for step in workflow["jobs"][job]["steps"]
                if step.get("id") == "discover"
            )
            for job in ("pr-status", "fork-pr-status")
        ]
        self.create_plugin_fixture()
        deleted_paths = (
            self.root
            / "plugins"
            / "demo"
            / "skills"
            / "sample"
            / "references"
            / "helper.md",
            self.root
            / "agentic-workflows"
            / "alpha"
            / "workflows"
            / "helper.json",
            self.root / "tests" / "agentic-workflows" / "test_graders.py",
        )
        for path in deleted_paths:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("Fixture input.\n", encoding="utf-8")

        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        for path in deleted_paths:
            with self.subTest(path=path.relative_to(self.root)):
                path.unlink()
                head = self.commit_fixture("Delete evaluation input")
                for status_script in status_scripts:
                    script = (
                        status_script.replace(
                            "${{ github.event.pull_request.base.sha }}", base
                        )
                        .replace(
                            "${{ github.event.pull_request.head.sha }}", head
                        )
                        .replace('"FETCH_HEAD"', f'"{head}"')
                    )
                    result = self.run_script(script)
                    self.assertEqual(
                        result.returncode, 0, result.stdout + result.stderr
                    )
                    self.assertIn(
                        "needs_eval=true",
                        self.output.read_text(encoding="utf-8"),
                    )
                base = head

    def test_pr_isolated_dependency_changes_select_consumers_and_status_gates(self):
        workflow = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "evaluation.yml").read_text(
                encoding="utf-8"
            )
        )
        status_scripts = [
            next(
                step["run"]
                for step in workflow["jobs"][job]["steps"]
                if step.get("id") == "discover"
            )
            for job in ("pr-status", "fork-pr-status")
        ]
        self.create_plugin_fixture(skill_name="first")
        for skill in ("second", "unrelated", "bundle"):
            path = self.root / "plugins" / "demo" / "skills" / skill / "SKILL.md"
            path.parent.mkdir(parents=True)
            path.write_text(f"---\nname: {skill}\ndescription: Sample.\n---\n", encoding="utf-8")
            if skill != "bundle":
                spec = self.root / "tests" / "demo" / skill / "eval.yaml"
                spec.parent.mkdir(parents=True)
                spec.write_text(f"name: {skill}\nstimuli: []\n", encoding="utf-8")
        manifest = self.root / "tests" / "demo" / "isolated-dependencies.json"
        manifest.write_text('{"first": ["bundle"], "second": ["bundle"]}\n', encoding="utf-8")
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")

        def selected(base, head):
            result = self.run_script(
                "& .\\eng\\evaluation\\find-targets.ps1",
                GATE_PR_NUMBER="1",
                GATE_BASE_SHA=base,
                GATE_HEAD_SHA=head,
                EVAL_EVENT_NAME="workflow_dispatch",
                INPUT_PLUGIN="",
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertNotIn("is_infra=true", self.output.read_text(encoding="utf-8"))
            return {
                path
                for entry in self.entries()
                if entry["target_kind"] == "skill"
                for path in entry["skills_path"].split()
            }

        def verify_status(base, head):
            for status_script in status_scripts:
                script = (
                    status_script.replace("${{ github.event.pull_request.base.sha }}", base)
                    .replace("${{ github.event.pull_request.head.sha }}", head)
                    .replace('"FETCH_HEAD"', f'"{head}"')
                )
                result = self.run_script(script)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("needs_eval=true", self.output.read_text(encoding="utf-8"))

        both = {"plugins/demo/skills/first", "plugins/demo/skills/second"}
        bundle_file = self.root / "plugins" / "demo" / "skills" / "bundle" / "caf\u00e9.md"
        bundle_file.write_text("Bundle guidance\n", encoding="utf-8")
        head = self.commit_fixture("Add a non-ASCII bundle file")
        self.assertEqual(selected(base, head), both)
        verify_status(base, head)
        base = head
        cases = (
            ("Remove a mapping", lambda: manifest.write_text('{"first": ["bundle"]}\n', encoding="utf-8")),
            ("Add a mapping", lambda: manifest.write_text(
                '{"first": ["bundle"], "second": ["bundle"]}\n', encoding="utf-8")),
            ("Edit the bundle", lambda: (
                self.root / "plugins" / "demo" / "skills" / "bundle" / "extra.md"
            ).write_text("Changed.\n", encoding="utf-8")),
            ("Delete the manifest", manifest.unlink),
        )
        for message, change in cases:
            with self.subTest(change=message):
                change()
                head = self.commit_fixture(message)
                self.assertEqual(selected(base, head), both)
                verify_status(base, head)
                base = head

        for value, error in (
            ('{"first": ["bundle"]} // comment', "Invalid tests/demo/isolated-dependencies.json"),
            ("{}", "expected a nonempty skill-to-dependency mapping"),
            ('[{"first": ["bundle"]}]', "expected a nonempty skill-to-dependency mapping"),
            ('{"typo": ["bundle"]}', "unknown consumer skill eval"),
            ('{"bundle": ["first"]}', "unknown consumer skill eval"),
            ('{"first": "bundle"}', "expected distinct sibling dependencies"),
            ('{"first": ["first"]}', "expected distinct sibling dependencies"),
            ('{"first": ["missing"]}', "unknown dependency skill"),
            ('{"first": ["../escape"]}', "invalid skill name"),
            ('{"../escape": ["bundle"]}', "invalid skill name"),
        ):
            with self.subTest(manifest=value):
                manifest.write_text(value + "\n", encoding="utf-8")
                head = self.commit_fixture("Write an invalid manifest")
                result = self.run_script(
                    "& .\\eng\\evaluation\\find-targets.ps1",
                    GATE_PR_NUMBER="1",
                    GATE_BASE_SHA=base,
                    GATE_HEAD_SHA=head,
                    EVAL_EVENT_NAME="workflow_dispatch",
                    INPUT_PLUGIN="",
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, normalized_output(result))
                if self.output.exists():
                    self.assertNotIn("entries=", self.output.read_text(encoding="utf-8"))

        manifest.write_text('{"first": ["bundle"], "second": ["bundle"]}\n', encoding="utf-8")
        base = self.commit_fixture("Restore a valid manifest")
        (self.root / "tests" / "demo" / "first" / "eval.yaml").unlink()
        head = self.commit_fixture("Delete a declared consumer eval without updating the manifest")
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("unknown consumer skill eval 'first'", normalized_output(result))

    def test_isolated_dependency_generation_fallback_in_workflow(self):
        if not shutil.which(BASH):
            self.skipTest("Bash is required for runner generation")
        selected = ["tests/demo/first/eval.yaml", "tests/demo/second/eval.yaml"]
        (self.root / "evaluation-expected-evals.txt").write_text(
            "\n".join(selected) + "\n", encoding="utf-8")
        start = self.vally_run.index("mapfile -t SELECTED_EVALS")
        stop = self.vally_run.index("# Record the runtime", start)
        script = self.root / "generate.sh"
        script.write_text(
            "set -e\n"
            "node() { printf '%s\\n' \"$@\" > generator-args; echo generated.yaml; return \"$GEN_STATUS\"; }\n"
            + self.vally_run[start:stop]
            + 'printf "%s\\n" "$EXPERIMENT_FILE" "${FILTER_ARGS[@]}"\n',
            encoding="utf-8",
        )
        for model, status, experiment in (
            ("fixture", 0, "generated.yaml"),
            ("fixture", 1, None),
            ("fixture", 2, "dotnet-skills.experiment.yaml"),
            ("auto", 0, "generated.yaml"),
            ("auto", 2, None),
        ):
            with self.subTest(model=model, generator_status=status):
                result = subprocess.run(
                    [BASH, script.name], cwd=self.root, text=True, capture_output=True, timeout=30,
                    env=dict(os.environ, RUNNER_TEMP=".", GITHUB_WORKSPACE=".", RESULTS_DIR="results",
                             PLUGIN="demo", MODEL=model, JUDGE_MODEL="fixture", ENTRY_MODEL="",
                             GEN_STATUS=str(status)),
                )
                args = (self.root / "generator-args").read_text(encoding="utf-8").splitlines()
                self.assertEqual([args[i + 1] for i, arg in enumerate(args) if arg == "--eval-path"], selected)
                self.assertEqual([args[i + 1] for i, arg in enumerate(args) if arg == "--auto-tier"],
                                 ["hydrafusion"] if model == "auto" else [])
                if experiment is None:
                    self.assertEqual(result.returncode, 1, normalized_output(result))
                    self.assertIn("static fallback is unsafe", result.stdout)
                else:
                    self.assertEqual(result.returncode, 0, normalized_output(result))
                    self.assertEqual(result.stdout.splitlines()[-5:],
                                     [experiment, "--eval-filter", selected[0], "--eval-filter", selected[1]])

    def test_pr_shared_workflow_inputs_select_all_packages(self):
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        for relative in (
            "tests/agentic-workflows/graders/check_result.py",
            "tests/agentic-workflows/RESULT_SCHEMA.md",
            "tests/agentic-workflows/test_graders.py",
            "tests/agentic-workflows/make_workflow_contexts.py",
        ):
            with self.subTest(relative=relative):
                shared = self.root / relative
                shared.parent.mkdir(parents=True, exist_ok=True)
                shared.write_text("shared input\n", encoding="utf-8")
                head = self.commit_fixture("Change shared workflow input")
                result = self.run_script(
                    "& .\\eng\\evaluation\\find-targets.ps1", GATE_PR_NUMBER="1",
                    GATE_BASE_SHA=base, GATE_HEAD_SHA=head, EVAL_EVENT_NAME="workflow_dispatch", INPUT_PLUGIN="")
                base = head
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                entries = self.entries()
                self.assertEqual({entry["package_path"] for entry in entries},
                                 {"agentic-workflows/alpha/aw.yml", "agentic-workflows/beta/aw.yml"})
                self.assertEqual(len(entries), 4)
                self.assertEqual(self.git("worktree", "list", "--porcelain").count("worktree "), 1)

    def create_infrastructure_canary_fixtures(self):
        for plugin, skill in (
            ("dotnet", "csharp-refactoring"),
            ("dotnet-msbuild", "build-perf-diagnostics"),
            ("dotnet-test", "dotnet-test-runner"),
        ):
            self.create_plugin_fixture(plugin, skill)
        self.create_agent_fixture(plugin="dotnet-msbuild", agent_name="build-perf")
        package = self.root / "agentic-workflows" / "build-failure-analysis"
        package.mkdir(parents=True)
        (package / "aw.yml").write_text(
            "includes: [workflows/main.md]\n", encoding="utf-8"
        )
        evaluation = (
            self.root
            / "tests"
            / "agentic-workflows"
            / "build-failure-analysis"
            / "eval.yaml"
        )
        evaluation.parent.mkdir(parents=True)
        evaluation.write_text(
            "name: build-failure-analysis\nstimuli: []\n", encoding="utf-8"
        )

    def test_infrastructure_change_uses_fixed_plugin_canaries(self):
        manifest = self.create_plugin_fixture()
        self.create_infrastructure_canary_fixtures()
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        manifest.write_text(
            manifest.read_text(encoding="utf-8").replace("1.0.0", "1.0.1"),
            encoding="utf-8",
        )
        find_targets = self.root / "eng" / "evaluation" / "find-targets.ps1"
        find_targets.write_text(
            find_targets.read_text(encoding="utf-8") + "\n# Infrastructure change.\n",
            encoding="utf-8",
        )
        head = self.commit_fixture("Change evaluation infrastructure")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        entries = self.entries()
        repeated_result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )
        self.assertEqual(
            repeated_result.returncode,
            0,
            repeated_result.stdout + repeated_result.stderr,
        )
        self.assertEqual(self.entries(), entries)
        self.assertEqual(len(entries), 10)
        self.assertEqual(
            {entry["target_kind"] for entry in entries},
            {"skill", "agent", "workflow"},
        )
        self.assertEqual(
            {entry["plugin"] for entry in entries},
            {"agentic-workflows", "dotnet", "dotnet-msbuild", "dotnet-test"},
        )
        self.assertEqual(
            {entry["skills_path"] for entry in entries},
            {
                "",
                "plugins/dotnet/skills/csharp-refactoring",
                "plugins/dotnet-msbuild/skills/build-perf-diagnostics",
                "plugins/dotnet-test/skills/dotnet-test-runner",
            },
        )
        canary_entries = [entry for entry in entries if "canary_stimuli" in entry]
        self.assertEqual(len(canary_entries), 2)
        canary_stimuli = canary_entries[0]["canary_stimuli"]
        runner_spec = (
            REPO_ROOT / "tests" / "dotnet-test" / "dotnet-test-runner" / "eval.yaml"
        )
        runner_stimuli = yaml.safe_load(runner_spec.read_text(encoding="utf-8"))["stimuli"]
        self.assertTrue(5 <= len(canary_stimuli) <= 15)
        self.assertEqual(len(canary_stimuli), len(set(canary_stimuli)))
        self.assertLess(set(canary_stimuli), {stimulus["name"] for stimulus in runner_stimuli})
        for entry in canary_entries:
            self.assertEqual(entry["skills_path"], "plugins/dotnet-test/skills/dotnet-test-runner")
            self.assertEqual(entry["canary_stimuli"], canary_stimuli)
        agent_entries = [
            entry for entry in entries if entry["target_kind"] == "agent"
        ]
        self.assertEqual(len(agent_entries), 2)
        self.assertEqual(
            {entry["name"] for entry in agent_entries},
            {
                "dotnet-msbuild--agent.build-perf--claude-sonnet-5.5",
                "dotnet-msbuild--agent.build-perf--gpt-6-luna",
            },
        )
        self.assertEqual(
            {entry["agents_path"] for entry in agent_entries},
            {"plugins/dotnet-msbuild/agents/build-perf.agent.md"},
        )
        self.assertEqual(
            {entry["eval_path"] for entry in agent_entries},
            {"tests/dotnet-msbuild/agent.build-perf/eval.yaml"},
        )
        workflow_entries = [
            entry for entry in entries if entry["target_kind"] == "workflow"
        ]
        self.assertEqual(len(workflow_entries), 2)
        self.assertEqual(
            {entry["name"] for entry in workflow_entries},
            {
                "agentic-workflows--build-failure-analysis--claude-sonnet-5.5",
                "agentic-workflows--build-failure-analysis--gpt-6-luna",
            },
        )
        self.assertEqual(
            {entry["package_path"] for entry in workflow_entries},
            {"agentic-workflows/build-failure-analysis/aw.yml"},
        )
        self.assertEqual(
            {entry["eval_path"] for entry in workflow_entries},
            {"tests/agentic-workflows/build-failure-analysis/eval.yaml"},
        )
        self.assertEqual(
            {entry["skills_path"] for entry in workflow_entries},
            {""},
        )
        self.assertEqual(
            {entry["agents_path"] for entry in workflow_entries},
            {""},
        )
        self.assertIn(
            "evaluating fixed Vally canaries: "
            "dotnet/csharp-refactoring, "
            "dotnet-msbuild/build-perf-diagnostics, "
            "dotnet-test/dotnet-test-runner; "
            "native agent canary: dotnet-msbuild/agent.build-perf; "
            "workflow canary: agentic-workflows/build-failure-analysis",
            result.stdout,
        )

        eval_path = self.root / "tests" / "dotnet-test" / "dotnet-test-runner" / "eval.yaml"
        with eval_path.open("a", encoding="utf-8") as eval_spec:
            eval_spec.write("# Skill eval change.\n")
        head = self.commit_fixture("Change runner eval alongside infrastructure")
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        entries = self.entries()
        self.assertEqual(len(entries), 2)
        for entry in entries:
            self.assertEqual(entry["skills_path"], "plugins/dotnet-test/skills/dotnet-test-runner")
            self.assertNotIn("canary_stimuli", entry)

    def test_version_only_change_has_no_model_targets(self):
        manifest = self.create_plugin_fixture()
        self.create_infrastructure_canary_fixtures()
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        manifest.write_text(
            manifest.read_text(encoding="utf-8").replace("1.0.0", "1.0.1"),
            encoding="utf-8",
        )
        head = self.commit_fixture("Stamp version")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        entries = self.entries()
        self.assertEqual(entries, [])

    def test_infrastructure_change_fails_when_plugin_canary_is_unavailable(self):
        self.create_plugin_fixture()
        self.create_plugin_fixture("dotnet", "csharp-refactoring")
        self.create_plugin_fixture("dotnet-msbuild", "build-perf-diagnostics")
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        find_targets = self.root / "eng" / "evaluation" / "find-targets.ps1"
        find_targets.write_text(
            find_targets.read_text(encoding="utf-8") + "\n# Infrastructure change.\n",
            encoding="utf-8",
        )
        head = self.commit_fixture("Change evaluation infrastructure")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "Infrastructure canary "
            "'dotnet-test/dotnet-test-runner' does not resolve to "
            "exactly one skill evaluation entry",
            normalized_output(result),
        )

    def test_infrastructure_change_fails_when_agent_canary_is_unavailable(self):
        self.create_plugin_fixture()
        for plugin, skill in (
            ("dotnet", "csharp-refactoring"),
            ("dotnet-msbuild", "build-perf-diagnostics"),
            ("dotnet-test", "dotnet-test-runner"),
        ):
            self.create_plugin_fixture(plugin, skill)
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        find_targets = self.root / "eng" / "evaluation" / "find-targets.ps1"
        find_targets.write_text(
            find_targets.read_text(encoding="utf-8")
            + "\n# Infrastructure change.\n",
            encoding="utf-8",
        )
        head = self.commit_fixture("Change evaluation infrastructure")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "Infrastructure canary "
            "'dotnet-msbuild/agent.build-perf' does not resolve to "
            "exactly one agent evaluation entry",
            normalized_output(result),
        )

    def test_infrastructure_change_fails_when_workflow_canary_is_unavailable(self):
        self.create_plugin_fixture()
        for plugin, skill in (
            ("dotnet", "csharp-refactoring"),
            ("dotnet-msbuild", "build-perf-diagnostics"),
            ("dotnet-test", "dotnet-test-runner"),
        ):
            self.create_plugin_fixture(plugin, skill)
        self.create_agent_fixture(plugin="dotnet-msbuild", agent_name="build-perf")
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        find_targets = self.root / "eng" / "evaluation" / "find-targets.ps1"
        find_targets.write_text(
            find_targets.read_text(encoding="utf-8")
            + "\n# Infrastructure change.\n",
            encoding="utf-8",
        )
        head = self.commit_fixture("Change evaluation infrastructure")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn(
            "Infrastructure canary 'agentic-workflows/build-failure-analysis' "
            "could not be resolved: Unknown workflow package "
            "'build-failure-analysis'",
            normalized_output(result),
        )

    def test_pr_malformed_changed_manifest_fails_target_discovery(self):
        manifest = self.create_plugin_fixture()
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        manifest.write_text("{ malformed", encoding="utf-8")
        head = self.commit_fixture("Break manifest")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        output = normalized_output(result)
        self.assertIn("target discovery cannot enumerate", output)
        self.assertIn("production surface", output)

    def test_pr_valid_manifest_without_agents_keeps_empty_agent_result(self):
        manifest = self.create_plugin_fixture()
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        manifest.write_text(
            '{"name":"demo","version":"1.0.1",'
            '"description":"Changed","skills":["./skills/"]}\n',
            encoding="utf-8",
        )
        head = self.commit_fixture("Change manifest")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        entries = self.entries()
        self.assertTrue(entries)
        self.assertEqual(
            {entry["target_kind"] for entry in entries},
            {"skill"},
        )

    def test_pr_fully_deleted_plugin_has_no_surviving_target(self):
        manifest = self.create_plugin_fixture()
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        shutil.rmtree(manifest.parent)
        shutil.rmtree(self.root / "tests" / "demo")
        head = self.commit_fixture("Remove manifest")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.entries(), [])

    def test_pr_removed_manifest_from_surviving_plugin_fails_closed(self):
        manifest = self.create_plugin_fixture()
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        manifest.unlink()
        head = self.commit_fixture("Remove manifest")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        output = normalized_output(result)
        self.assertIn("target discovery cannot enumerate", output)
        self.assertIn("production surface", output)

    def test_pr_merge_base_failure_fails_closed(self):
        self.git("init", "--quiet")
        head = self.commit_fixture("Fixture base")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA="not-a-commit",
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(
            "Could not determine a merge base",
            normalized_output(result),
        )

    def test_pr_diff_failure_fails_closed(self):
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        changed = self.root / "changed.txt"
        changed.write_text("changed\n", encoding="utf-8")
        head = self.commit_fixture("Change file")

        real_git = shutil.which("git")
        self.assertIsNotNone(real_git)
        wrapper_dir = self.root / "fake-bin"
        wrapper_dir.mkdir()
        if os.name == "nt":
            wrapper = wrapper_dir / "git.cmd"
            wrapper.write_text(
                '@echo off\r\n'
                'if "%1"=="diff" exit /b 42\r\n'
                f'"{real_git}" %*\r\n',
                encoding="utf-8",
            )
        else:
            wrapper = wrapper_dir / "git"
            wrapper.write_text(
                "#!/bin/sh\n"
                'if [ "$1" = "diff" ]; then exit 42; fi\n'
                f'exec "{real_git}" "$@"\n',
                encoding="utf-8",
            )
            wrapper.chmod(0o755)

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
            PATH=str(wrapper_dir) + os.pathsep + os.environ["PATH"],
        )

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(
            "Could not enumerate changed files",
            normalized_output(result),
        )

    def test_agent_source_change_with_missing_manifest_fails_closed(self):
        agent = self.create_agent_fixture()
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        agent.write_text(agent.read_text(encoding="utf-8") + "\nChanged.\n",
                         encoding="utf-8")
        head = self.commit_fixture("Change agent")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("plugin.json is missing", result.stdout + result.stderr)

    def test_agent_source_change_with_invalid_manifest_fails_closed(self):
        agent = self.create_agent_fixture("{ malformed")
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        agent.write_text(agent.read_text(encoding="utf-8") + "\nChanged.\n",
                         encoding="utf-8")
        head = self.commit_fixture("Change agent")

        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1",
            GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base,
            GATE_HEAD_SHA=head,
            EVAL_EVENT_NAME="workflow_dispatch",
            INPUT_PLUGIN="",
        )

        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("plugin.json is invalid", result.stdout + result.stderr)

    def test_missing_spec_unknown_package_and_traversal_fail_closed(self):
        for selected in ("missing", "../alpha", "alpha/.."):
            with self.subTest(selected=selected):
                result = self.run_script(self.dispatch, PLUGIN="agentic-workflows", SKILL=selected)
                self.assertNotEqual(result.returncode, 0, result.stdout)
        (self.root / "tests" / "agentic-workflows" / "alpha" / "eval.yaml").unlink()
        result = self.run_script(self.dispatch, PLUGIN="agentic-workflows", SKILL="alpha")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("has no tests/agentic-workflows/alpha/eval.yaml", result.stderr)

    def test_infrastructure_paths_select_evals_and_both_pr_status_gates(self):
        canary_skills = {
            "dotnet": "csharp-refactoring",
            "dotnet-msbuild": "build-perf-diagnostics",
            "dotnet-test": "dotnet-test-runner",
        }
        for plugin, skill in canary_skills.items():
            skill_file = self.root / "plugins" / plugin / "skills" / skill / "SKILL.md"
            skill_file.parent.mkdir(parents=True)
            skill_file.write_text(
                f"---\nname: {skill}\ndescription: Fixture\n---\n",
                encoding="utf-8",
            )
            spec = self.root / "tests" / plugin / skill / "eval.yaml"
            spec.parent.mkdir(parents=True)
            spec.write_text(f"name: {skill}\nstimuli: []\n", encoding="utf-8")

        agent_plugin = self.root / "plugins" / "dotnet-msbuild"
        (agent_plugin / "plugin.json").write_text(
            '{"name":"dotnet-msbuild","version":"1.0.0"}\n',
            encoding="utf-8",
        )
        agent = agent_plugin / "agents" / "build-perf.agent.md"
        agent.parent.mkdir(parents=True)
        agent.write_text(
            "---\nname: build-perf\ndescription: Fixture\n---\n",
            encoding="utf-8",
        )
        agent_spec = self.root / "tests" / "dotnet-msbuild" / "agent.build-perf" / "eval.yaml"
        agent_spec.parent.mkdir(parents=True)
        agent_spec.write_text("name: build-perf\nstimuli: []\n", encoding="utf-8")

        workflow_package = self.root / "agentic-workflows" / "build-failure-analysis"
        workflow_package.mkdir(parents=True)
        (workflow_package / "aw.yml").write_text(
            "includes: [workflows/main.md]\n",
            encoding="utf-8",
        )
        workflow_spec = (
            self.root
            / "tests"
            / "agentic-workflows"
            / "build-failure-analysis"
            / "eval.yaml"
        )
        workflow_spec.parent.mkdir(parents=True)
        workflow_spec.write_text(
            "name: build-failure-analysis\nstimuli: []\n",
            encoding="utf-8",
        )
        paths = (
            "eng/evaluation-tools/package-lock.json",
            "eng/evaluation-tools/vally.mjs",
            "eng/run-skill-evals.sh",
            "eng/skill-validator/src/Evaluate/OverfittingJudge.cs",
            "eng/skill-validator/Directory.Build.props",
            "eng/evaluation/nuget.config",
            "global.json",
        )
        self.git("init", "--quiet")
        base = self.commit_fixture("Fixture base")
        workflow = yaml.safe_load(
            (REPO_ROOT / ".github" / "workflows" / "evaluation.yml").read_text(encoding="utf-8"))
        status_scripts = [
            next(step["run"] for step in workflow["jobs"][job]["steps"]
                 if step.get("id") == "discover")
            for job in ("pr-status", "fork-pr-status")
        ]

        def verify_status(base, head, expected):
            for status_script in status_scripts:
                script = (status_script
                          .replace("${{ github.event.pull_request.base.sha }}", base)
                          .replace("${{ github.event.pull_request.head.sha }}", head)
                          .replace('"FETCH_HEAD"', f'"{head}"'))
                result = self.run_script(script)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(f"needs_eval={expected}", self.output.read_text(encoding="utf-8"))

        for relative in paths:
            with self.subTest(relative=relative):
                path = self.root / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("{}\n" if relative == "global.json" else "changed input\n", encoding="utf-8")
                head = self.commit_fixture("Change evaluation input")
                result = self.run_script(
                    "& .\\eng\\evaluation\\find-targets.ps1", GATE_PR_NUMBER="1",
                    GATE_BASE_SHA=base, GATE_HEAD_SHA=head, EVAL_EVENT_NAME="workflow_dispatch", INPUT_PLUGIN="")
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn("is_infra=true", self.output.read_text(encoding="utf-8"))
                entries = self.entries()
                selected_plugins = {entry["plugin"] for entry in entries}
                self.assertTrue(set(canary_skills).issubset(selected_plugins))
                self.assertTrue(
                    any(
                        entry["plugin"] == "dotnet-msbuild"
                        and entry["target_kind"] == "agent"
                        for entry in entries
                    )
                )
                self.assertTrue(
                    any(entry["plugin"] == "agentic-workflows" for entry in entries)
                )
                verify_status(base, head, "true")
                base = head

        # A deletion must still select evaluation; docs-only changes must not.
        (self.root / "eng" / "run-skill-evals.sh").unlink()
        head = self.commit_fixture("Delete local entry point")
        verify_status(base, head, "true")
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1", GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base, GATE_HEAD_SHA=head, EVAL_EVENT_NAME="workflow_dispatch", INPUT_PLUGIN="")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("is_infra=true", self.output.read_text(encoding="utf-8"))
        base = head
        # A rename must still expose the removed recognized input path.
        self.git("mv", "eng/evaluation/nuget.config", "eng/evaluation/nuget.config.disabled")
        head = self.commit_fixture("Rename feed configuration")
        self.assertTrue(self.git("diff", "--name-status", base, head).startswith("R100"))
        verify_status(base, head, "true")
        result = self.run_script(
            "& .\\eng\\evaluation\\find-targets.ps1", GATE_PR_NUMBER="1",
            GATE_BASE_SHA=base, GATE_HEAD_SHA=head, EVAL_EVENT_NAME="workflow_dispatch", INPUT_PLUGIN="")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("is_infra=true", self.output.read_text(encoding="utf-8"))
        base = head
        (self.root / "README.md").write_text("Documentation only\n", encoding="utf-8")
        head = self.commit_fixture("Change documentation")
        verify_status(base, head, "false")

    def test_runner_matrix_validation_binds_workflow_identity(self):
        if not shutil.which(BASH):
            self.skipTest("Bash is required for runner matrix validation")
        script = self.root / "matrix-validation.sh"
        script.write_text(self.matrix_validation, encoding="utf-8")
        environment = dict(
            os.environ, ENTRY_PLUGIN="agentic-workflows", ENTRY_NAME="agentic-workflows--alpha--executor",
            ENTRY_TARGET_KIND="workflow", ENTRY_PACKAGE_PATH="agentic-workflows/alpha/aw.yml",
            ENTRY_SKILLS_PATH="", ENTRY_AGENTS_PATH="", ENTRY_EVAL_PATH="tests/agentic-workflows/alpha/eval.yaml",
            ENTRY_MODEL="executor", ENTRY_JUDGE="judge")
        for changes, success in (
            ({}, True),
            ({"ENTRY_PACKAGE_PATH": "agentic-workflows/../aw.yml"}, False),
            ({"ENTRY_EVAL_PATH": "tests/agentic-workflows/beta/eval.yaml"}, False),
            ({"ENTRY_NAME": "agentic-workflows--beta--executor"}, False),
            ({"ENTRY_AGENTS_PATH": "plugins/agentic-workflows/agents/other.agent.md"}, False),
        ):
            with self.subTest(changes=changes):
                result = subprocess.run(
                    [BASH, "matrix-validation.sh"],
                    cwd=self.root, env=dict(environment, **changes), text=True, capture_output=True, timeout=30)
                self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
