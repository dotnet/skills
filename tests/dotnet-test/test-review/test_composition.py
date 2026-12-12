"""Exercise the installed-plugin composition contract through the shipping CLI."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[3]
SUITE = Path(__file__).resolve().parent
PROMPT = (
    "Load the test-review skill and grade only "
    "ShippingTests.test_standard_quote_calculates_cost in test_shipping.py for "
    "readiness, supporting A-F quality, and its smallest useful improvement. "
    "Production is shipping.py. This test claims the correct standard cost "
    "calculation for subtotal 50, not merely positivity. Leave files unchanged "
    "and do not run tests, build, import production, execute mutations, or "
    "invoke an agent. Include the evidence behind the finding and put the decision "
    "in one row under Test | Result | Quality | Notes | How to improve. Include the "
    "letter and score band in Quality."
)
SKILL = "test-review"
READ_TOOLS = {"view", "read_file", "glob", "grep", "rg"}
REFERENCES = ("grade-tests.md", "per-test-read-only.md", "lang-python.md")


def digest_tree(root):
    return {
        str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in sorted(root.rglob("*")) if path.is_file()
    }


def verify_events(events):
    report_index, report = next(
        (index, event["data"]["content"])
        for index, event in reversed(list(enumerate(events)))
        if event["type"] == "assistant.message" and event["data"].get("content")
    )
    starts = [
        (index, event["data"]) for index, event in enumerate(events)
        if event["type"] == "tool.execution_start"
    ]
    completions = {
        event["data"]["toolCallId"]: (index, event["data"])
        for index, event in enumerate(events) if event["type"] == "tool.execution_complete"
    }
    skills = [
        call["arguments"].get("skill")
        for _, call in starts if call["toolName"] == "skill"
    ]
    assert skills == [SKILL], f"Expected one load of {SKILL} and no nested skills: {skills}"
    for index, call in starts:
        assert call["toolName"] in READ_TOOLS | {"skill"}, f"Unexpected execution or delegation: {call}"
        completion_index, completion = completions.get(call["toolCallId"], (-1, {}))
        assert completion.get("success") is True, (
            f"Failed or incomplete tool call: {call}"
        )
        assert index < completion_index < report_index, (
            f"Tool must finish before the final report: {call}"
        )
    skill_call = next(call for _, call in starts if call["toolName"] == "skill")
    loaded_at = completions[skill_call["toolCallId"]][0]
    reference_reads = [
        (index, "/" + call["arguments"].get("path", "").replace("\\", "/"))
        for index, call in starts if call["toolName"] in {"view", "read_file"}
    ]
    for name in REFERENCES:
        expected = f"/{SKILL}/references/{name}"
        assert any(index > loaded_at and path.endswith(expected)
                   for index, path in reference_reads), f"Owned reference not read after skill load: {name}"
    output = report
    assert re.search(
        r"\|\s*Test\s*\|\s*Result\s*\|\s*Quality\s*\|\s*Notes\s*\|\s*How to improve\s*\|",
        output,
    ), "The grading report lost its required fields"
    assert re.search(r"Candidate survivor[\s\S]*unverified", output, re.I)
    target_rows = [
        line.split("|")[1:-1] for line in output.splitlines()
        if line.lstrip().startswith("|")
        and re.search(r"\btest_standard_quote_calculates_cost\b", line.split("|")[1])
    ]
    assert len(target_rows) == 1 and len(target_rows[0]) == 5, (
        "Expected exactly one complete target grading row"
    )
    _, result, quality, _, action = target_rows[0]
    assert result.strip(" *") == "Failed", "The test missed a proven assertion improvement"
    assert re.match(r"[A-F]\b", quality.strip(" *")), "The report omitted a supporting letter grade"
    assert re.search(r"cost[^\r\n]*\b10\b|\b10\b[^\r\n]*cost", action, re.I), (
        "The target How to improve cell must specify the concrete cost-10 assertion"
    )
    assert not re.search(
        r"Pseudo.mutation[^\r\n]*N/A|^\s*(?:\*\*)?(?:Result:\s*)?(Strong|Mixed|Weak)\b",
        output, re.I | re.M,
    ), "Composition returned a fallback or a standalone suite verdict"
    assert not re.search(r"\b\d+\s*/\s*\d+\s*(mutations?|kill)|mutation score\s*[:=]\s*\d", output, re.I)
    return {"skills": skills, "tools": [call["toolName"] for _, call in starts], "output": output}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", required=True, help="Shipping Copilot CLI executable")
    parser.add_argument("--model", required=True)
    parser.add_argument("--results-dir", required=True, type=Path)
    args = parser.parse_args()
    args.results_dir.mkdir(parents=True, exist_ok=True)
    version = subprocess.run(
        [args.cli, "--version"], check=True, capture_output=True, text=True, timeout=30,
    ).stdout.strip().splitlines()[0]
    environment = dict(os.environ)
    if not any(environment.get(key) for key in ("COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN")):
        token = subprocess.run(
            ["gh", "auth", "token"], check=True, capture_output=True, text=True, timeout=30,
        ).stdout.strip()
        if not token:
            raise RuntimeError("GitHub CLI did not supply a token for the isolated run")
        environment["COPILOT_GITHUB_TOKEN"] = token
    with tempfile.TemporaryDirectory(prefix="composition-", dir=args.results_dir) as temporary:
        root = Path(temporary)
        workspace = root / "workspace"
        shutil.copytree(SUITE / "fixtures" / "focused-mutations", workspace)
        plugin = root / "dotnet-test"
        shutil.copytree(ROOT / "plugins" / "dotnet-test", plugin)
        original = digest_tree(workspace)
        original_plugin = digest_tree(plugin)
        environment["COPILOT_HOME"] = str(root / "copilot-home")
        command = [
            args.cli, "-C", str(workspace), "--plugin-dir", str(plugin),
            "--add-dir", str(plugin), "--no-auto-update", "--disable-builtin-mcps",
            "--no-ask-user", "--allow-all-tools", "--available-tools=skill,view,glob,rg",
            "--model", args.model, "--output-format", "json", "--stream", "off",
            "-p", PROMPT,
        ]
        result = subprocess.run(
            command, env=environment, capture_output=True, text=True,
            encoding="utf-8", timeout=180,
        )
        (args.results_dir / "events.jsonl").write_text(result.stdout, encoding="utf-8")
        (args.results_dir / "stderr.txt").write_text(result.stderr, encoding="utf-8")
        assert result.returncode == 0, f"CLI failed ({result.returncode}): {result.stderr}"
        events = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
        evidence = verify_events(events)
        assert digest_tree(workspace) == original, "Analysis changed or executed fixture files"
        assert digest_tree(plugin) == original_plugin, "Analysis changed plugin files"
        evidence.update(cli_version=version, model=args.model, exit_code=result.returncode)
        (args.results_dir / "result.json").write_text(
            json.dumps(evidence, indent=2), encoding="utf-8",
        )
        print(f"{version}: review loaded once and read all three grading references without side effects.")


if __name__ == "__main__":
    main()
