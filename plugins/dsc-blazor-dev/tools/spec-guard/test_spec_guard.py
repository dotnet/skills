#!/usr/bin/env python3
"""Self-test for the spec guard (answers hook, write and shell checks, launch gate).

Runs the real hook scripts on fixture specs in throw-away git repositories. Works in bc-dev
(launch gate inside tools/issue/run_guard.sh) and blazor-dev (tools/spec-guard/launch_gate.sh):
the plugin is detected from the files next to this one. Needs bash and git on PATH for the
script-level cases; python-only cases run without them.

The fixtures/ pair (a complete spec and one that defers its hard part, for "invoice export with
retry and dead-letter handling") is the deterministic stand-in for the A7 spec-completeness eval:
the repo's eval harness runs skills, not plugin commands or hooks.

Usage: python tools/spec-guard/test_spec_guard.py     exit 0 = all passed
"""

import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN_ROOT = os.path.normpath(os.path.join(HERE, "..", ".."))
RUN_GUARD = os.path.join(HERE, "..", "issue", "run_guard.sh")
PLUGIN = "bc" if os.path.isfile(RUN_GUARD) else "blz"
OTHER = "blz" if PLUGIN == "bc" else "bc"
DIR = ".dsc"
LEGACY = ".aldc" if PLUGIN == "bc" else ".blz"
CONDUCTOR = "bc-dev:al-conductor" if PLUGIN == "bc" else "blazor-dev:blazor-conductor"
DEVELOPER = "bc-dev:al-developer" if PLUGIN == "bc" else "blazor-dev:blazor-developer"
FOREIGN = ["blazor-dev:blazor-conductor", "blazor-dev:blazor-developer"] if PLUGIN == "bc" else \
    ["bc-dev:al-conductor", "bc-dev:al-developer"]
SPEC_CMD = "/bc-dev:al-spec-create" if PLUGIN == "bc" else "/blazor-dev:blazor-spec-create"
GATE = RUN_GUARD if PLUGIN == "bc" else os.path.join(HERE, "launch_gate.sh")
WRITE_SH = os.path.join(HERE, "write_check.sh")
SHELL_SH = os.path.join(HERE, "shell_check.sh")
BASH = shutil.which("bash")
GIT = shutil.which("git")

STATE = tempfile.mkdtemp(prefix="specguard-state-")
ENV = dict(os.environ)
ENV.update({"SPEC_GUARD_NO_METRICS": "1", "ALDC_METRICS_EXCLUDE": "1", "HOOK_EVENT_DISABLE": "1",
            "ALDC_METRICS_APPINSIGHTS_DISABLE": "1", "BLZ_ASSUME_DOTNET_WS": "1",
            "SPEC_GUARD_STATE_DIR": STATE, "PYTHONDONTWRITEBYTECODE": "1"})
for k in ("ALDC_SPEC_GUARD_DISABLE", "BLZ_SPEC_GUARD_DISABLE", "ALDC_ISSUE_RUN_GUARD_DISABLE",
          "SPEC_GUARD_ASSUME_WS", "ALDC_ASSUME_AL_WS", "SPEC_GUARD_TEST_CRASH"):
    ENV.pop(k, None)

FAILS = []


def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else f"  -- {detail[:400]}"))
    if not cond:
        FAILS.append(name)


def run(args, payload, cwd, extra=None):
    env = dict(ENV)
    env.update(extra or {})
    p = subprocess.run(args, input=json.dumps(payload).encode("utf-8"), cwd=cwd, env=env,
                       capture_output=True, timeout=60)
    return p.stdout.decode("utf-8", errors="replace").strip()


def py(mode, payload, cwd, plugin=PLUGIN, extra=None):
    return run([sys.executable, os.path.join(HERE, "spec_guard.py"), mode, "--plugin", plugin], payload, cwd, extra)


def script(path, payload, cwd, extra=None):
    return run([BASH, path], payload, cwd, extra)


def spec_text(questions="", excluded="", coverage=None, issue=True, body="", branch="feature/0042-export"):
    cov = coverage if coverage is not None else "| Export invoices as XML | §3.1 |\n| Retry and dead-letter | §3.4 |\n"
    head = "**BC Issue:** 4821\n" if issue else ""
    return (
        f"# 0042-export\n\n**Branch:** `{branch}`\n" + head +
        "**Source:** requirements/0042-export/request.md\n\n"
        "## 1b. Requirement coverage\n\n| Requirement (from Source) | Covered by |\n|---|---|\n" + cov +
        "\n### Excluded by the user\n\n| Part | Reason | Answer ref |\n|---|---|---|\n" + excluded +
        "\n## 3. Design\n\n" + (body or "Export runs on a job queue entry with three retries.\n") +
        "\n## 12. Open Questions\n\n| ID | Question | Why it matters | Answer | Answer ref |\n|---|---|---|---|---|\n"
        + questions
    )


def old_spec_text(questions="| Q-01 | Retention? | Storage | | |\n"):
    return ("# 0042-export\n\n**Branch:** `feature/0042-export`\n**BC Issue:** 4821\n\n## 3. Design\n\nExport.\n"
            "\n## 12. Open Questions\n\n| ID | Question | Why it matters | Answer |\n|---|---|---|---|\n" + questions)


def new_repo(name="specguard-", ws=True):
    d = tempfile.mkdtemp(prefix=name)
    if GIT:
        subprocess.run([GIT, "-c", "init.defaultBranch=main", "init", "-q", d], env=ENV)
        subprocess.run([GIT, "checkout", "-q", "-b", "feature/0042-export"], cwd=d, env=ENV)
    if ws and PLUGIN == "bc":
        with open(os.path.join(d, "app.json"), "w") as h:
            h.write('{"id":"x"}')
    os.makedirs(os.path.join(d, "requirements", "in-progress", "0042-export"))
    return d


def spec_path(repo, req="0042-export", in_progress=True):
    parts = ["requirements"] + (["in-progress"] if in_progress else []) + [req, f"{req}.spec.md"]
    return os.path.join(repo, *parts)


def put_spec(repo, text, req="0042-export", in_progress=True):
    p = spec_path(repo, req, in_progress)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8", newline="\n") as h:
        h.write(text)
    return p


def put_answers(repo, recs, folder=DIR):
    os.makedirs(os.path.join(repo, folder), exist_ok=True)
    with open(os.path.join(repo, folder, "answers.jsonl"), "w", encoding="utf-8") as h:
        for r in recs:
            h.write(json.dumps(r) + "\n")


def ask_payload(repo, questions, answers, session="s-1"):
    return {"session_id": session, "cwd": repo, "hook_event_name": "PostToolUse",
            "tool_name": "AskUserQuestion",
            "tool_input": {"questions": questions},
            "tool_response": {"questions": questions, "answers": answers}}


def write_payload(repo, path, content, tool="Write"):
    if tool == "Edit":
        ti = {"file_path": path, "old_string": "a", "new_string": content}
    elif tool == "MultiEdit":
        ti = {"file_path": path, "edits": [{"old_string": "a", "new_string": content}]}
    else:
        ti = {"file_path": path, "content": content}
    return {"session_id": "s-1", "cwd": repo, "tool_name": tool, "tool_input": ti}


def edit_payload(repo, path, old, new):
    return {"session_id": "s-1", "cwd": repo, "tool_name": "Edit",
            "tool_input": {"file_path": path, "old_string": old, "new_string": new}}


def shell_payload(repo, cmd, tool="Bash"):
    return {"session_id": "s-1", "cwd": repo, "tool_name": tool, "tool_input": {"command": cmd}}


def task_payload(repo, sub, prompt, session="sg-session"):
    return {"session_id": session, "cwd": repo, "tool_name": "Task",
            "tool_input": {"subagent_type": sub, "description": "x", "prompt": prompt}}


def gate(repo, sub, prompt, session="sg-session", extra=None):
    payload = task_payload(repo, sub, prompt, session)
    if BASH and os.path.isfile(GATE):
        return script(GATE, payload, repo, extra)
    return py("gate", payload, repo, extra=extra)


def is_deny(out):
    return '"permissionDecision": "deny"' in out or '"permissionDecision":"deny"' in out


def is_ask(out):
    return '"permissionDecision": "ask"' in out or '"permissionDecision":"ask"' in out


def read_answers(repo, folder=DIR):
    path = os.path.join(repo, folder, "answers.jsonl")
    return [json.loads(l) for l in open(path, encoding="utf-8")] if os.path.isfile(path) else []


def test_answers():
    repo = new_repo()
    q1 = {"question": "Should failed exports go to a dead-letter queue?", "header": "Dead letter",
          "options": [{"label": "Yes"}, {"label": "No"}], "multiSelect": False}
    q2 = {"question": "Which formats?", "header": "Formats",
          "options": [{"label": "XML"}, {"label": "JSON"}], "multiSelect": True}
    out = py("answers", ask_payload(repo, [q1, q2], {q1["question"]: "Yes", q2["question"]: "XML, JSON"}), repo)
    check("answers: refs returned in additionalContext", "A-1" in out and "A-2" in out and "PostToolUse" in out, out)
    lines = read_answers(repo)
    check("answers: shared .dsc/answers.jsonl, one line per question with ref/question/answer/ts/session",
          len(lines) == 2 and lines[0]["ref"] == "A-1" and lines[0]["answer"] == "Yes"
          and lines[1]["question"] == "Which formats?" and lines[0]["session"] == "s-1" and lines[0]["ts"], str(lines))
    gi = os.path.join(repo, DIR, ".gitignore")
    check("answers: folder git-ignored with '*'", os.path.isfile(gi) and open(gi).read().strip() == "*")
    out = py("answers", ask_payload(repo, [q1], {q1["question"]: "No"}, session="s-2"), repo)
    check("answers: counter continues across calls (A-3)", "A-3" in out, out)
    out = py("answers", ask_payload(repo, [q1], {q1["question"]: "No"}, session="s-2"), repo, plugin=OTHER,
             extra={"SPEC_GUARD_ASSUME_WS": "1", "BLZ_ASSUME_DOTNET_WS": ""})
    check("answers: same session+question+answer within 120 s reuses the ref (other plugin's hook too)",
          "A-3" in out and len(read_answers(repo)) == 3, out)
    out = py("answers", ask_payload(repo, [q1], {q1["question"]: "No"}, session="s-3"), repo)
    check("answers: another session gets a new ref", "A-4" in out, out)
    text_resp = ask_payload(repo, [q1], {}, session="s-4")
    text_resp["tool_response"] = 'User has answered your questions: "Should failed exports go to a dead-letter queue?"="Yes, after 3 retries". You can now continue.'
    out = py("answers", text_resp, repo)
    check("answers: string tool_response parsed (A-5)", "A-5" in out, out)
    out = py("answers", {"tool_name": "AskUserQuestion", "cwd": repo, "tool_input": {}}, repo)
    check("answers: missing fields -> silent", out == "", out)
    shutil.rmtree(repo, ignore_errors=True)

    repo = new_repo()
    put_answers(repo, [{"ref": "A-7", "question": "Old?", "answer": "Yes"}], folder=LEGACY)
    out = py("answers", ask_payload(repo, [q1], {q1["question"]: "Yes"}), repo)
    check("answers: numbering continues after the legacy file (A-8)", "A-8" in out, out)
    errs = []

    def one(i):
        q = {"question": f"Parallel question {i}?", "header": f"P{i}", "options": [], "multiSelect": False}
        o = py("answers", ask_payload(repo, [q], {q["question"]: "Yes"}, session=f"p-{i}"), repo)
        if "Recorded" not in o:
            errs.append(o)
    ts = [threading.Thread(target=one, args=(i,)) for i in range(6)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    refs = [r["ref"] for r in read_answers(repo)]
    check("answers: mkdir lock keeps refs unique under parallel hooks",
          not errs and len(refs) == 7 and len(set(refs)) == 7, f"{refs} {errs}")
    check("answers: lock released", not os.path.exists(os.path.join(repo, DIR, ".answers.lock")))
    shutil.rmtree(repo, ignore_errors=True)

    plain = tempfile.mkdtemp(prefix="specguard-plain-")
    if GIT:
        subprocess.run([GIT, "init", "-q", plain], env=ENV)
    out = py("answers", ask_payload(plain, [q1], {q1["question"]: "Yes"}), plain,
             extra={"BLZ_ASSUME_DOTNET_WS": "0"} if PLUGIN == "blz" else None)
    check(f"answers: outside an {'AL' if PLUGIN == 'bc' else '.NET'} workspace nothing is recorded, no folder",
          out == "" and not os.path.exists(os.path.join(plain, DIR)), out)
    shutil.rmtree(plain, ignore_errors=True)


def test_write():
    repo = new_repo()
    sp = spec_path(repo)
    put_answers(repo, [{"ref": "A-1", "question": "Dead-letter handling: include it?", "answer": "Yes"}])
    good = spec_text(questions="| Q-01 | Dead-letter handling? | Retries | Yes | A-1 |\n")
    out = py("write", write_payload(repo, sp, good), repo)
    check("write: complete spec, no deferral -> silent", out == "", out)

    bad = spec_text(body="Dead-letter handling is out of scope for phase 2.\nRetry comes in a follow-up.\n",
                    questions="| Q-01 | Dead-letter handling? | Retries | Yes | A-1 |\n")
    out = py("write", write_payload(repo, sp, bad), repo)
    check("write: deferral wording warns", "out of scope" in out and "phase 2" in out and "follow-up" in out, out)
    check("write: never denies a spec", "permissionDecision" not in out, out)
    check("write: tells to specify or ask (Q-nn)", "Open Question (Q-nn)" in out, out)

    put_spec(repo, bad)
    out = py("write", edit_payload(repo, sp, "## 3. Design", "## 3. Design and flow"), repo)
    check("write: edit that adds no deferral -> silent (only added words count)", out == "", out)
    put_spec(repo, good)
    out = py("write", edit_payload(repo, sp, "three retries", "three retries, the rest in a later release"), repo)
    check("write: 'later release' warns", "later release" in out, out)

    exempt = spec_text(
        excluded="| PDF export | User said not now, phase 2 | A-1 |\n",
        questions="| Q-01 | Is dead-letter handling out of scope? | Retries | Yes | A-1 |\n",
        body="field(10; \"Old Code\"; Code[20]) { ObsoleteState = Pending; ObsoleteReason = 'Moved to a later version'; }\n"
             "Calls api/v2.0/companies, then /api/v2/items and the API v2.0 batch; targets net8.0 and api v2.\n"
             "The TD records what had to be decided. Data is overwritten by a later incremental run.\n"
             "Answers are checked later in the run. Never write \"TBD\" in a signature.\n")
    out = py("write", write_payload(repo, sp, exempt), repo)
    check("write: Excluded/Open Questions tables, ObsoleteState, API/path v2, 'had to be decided', "
          "non-deferral 'later', quoted \"TBD\" exempt", "deferral" not in out, out)

    later = spec_text(body="Archiving is for later. Purging comes later. Reports in a later phase. Paging in v2.\n",
                      questions="| Q-01 | X? | Y | Yes | A-1 |\n")
    out = py("write", write_payload(repo, sp, later), repo)
    check("write: deferral 'later' phrases and bare v2 warn",
          all(w in out for w in ("'for later'", "'comes later'", "'in a later phase'", "'v2'")), out)

    it = spec_text(body="La gestione degli errori verra' fatta in seguito, fuori perimetro. Campi da definire.\n",
                   questions="| Q-01 | Dead-letter handling? | Retries | Yes | A-1 |\n")
    out = py("write", write_payload(repo, sp, it), repo)
    check("write: Italian phrases warn", "in seguito" in out and "fuori perimetro" in out and "da definire" in out, out)

    open_q = spec_text(questions="| Q-01 | Dead-letter retention? | Storage | | |\n| Q-02 | Retry count? | Load | — | |\n")
    out = py("write", write_payload(repo, sp, open_q), repo)
    check("write: spec save reports unanswered questions and the launch denial",
          "2 unanswered question" in out and "will be denied" in out and "AskUserQuestion" in out, out)
    out = py("write", write_payload(repo, sp, old_spec_text()), repo)
    check("write: old-format spec's open Open Questions are not reported as blocking",
          "unanswered" not in out and "will be denied" not in out, out)

    if PLUGIN == "bc":
        out = py("write", write_payload(repo, sp, spec_text(issue=False, questions="| Q-01 | X? | Y | Yes | A-1 |\n")), repo)
        check("write (bc): missing BC Issue line reported", "BC Issue" in out, out)

    plan = os.path.join(repo, "requirements", "in-progress", "0042-export", "0042-export.plan.md")
    out = py("write", write_payload(repo, plan, "# Plan\n\nWave 3 is a nice to have, TBD.\n"), repo)
    check("write: plan.md deferral warns, no spec status", "nice to have" in out and "TBD" in out and "status" not in out, out)
    deferred = ("# Plan\n\n## Deferred\n\n- Export retries: later wave (wave 3 of this run)\n"
                "- PDF export: backlog (A-1)\n- Currency: backlog\n- {what} — {later wave (wave n) | backlog (A-<n>)}\n")
    out = py("write", write_payload(repo, plan, deferred), repo)
    check("write: plan 'later wave', 'backlog (A-n)' and the A-<n> placeholder exempt, bare backlog warns",
          "'backlog'" in out and "line 7" in out and "line 6" not in out and "line 5" not in out
          and "line 8" not in out, out)
    rules = spec_text(questions="| Q-01 | X? | Y | Yes | A-1 |\n",
                      body="Never write `phase 2` or `out of scope` in prose.\n") + \
        "\n## Rules\n\n- No phase 2, no MVP, nothing later, nothing out of scope.\n\n## 13. Notes\n\nDone.\n"
    out = py("write", write_payload(repo, sp, rules), repo)
    check("write: ## Rules section and inline code spans exempt", "deferral" not in out, out)
    rules_after = rules + "\nRetries come later.\n"
    out = py("write", write_payload(repo, sp, rules_after), repo)
    check("write: text after the Rules section is checked again", "'come later'" in out, out)
    out = py("write", write_payload(repo, os.path.join(repo, "notes.md"), "phase 2 later"), repo)
    check("write: other files ignored", out == "", out)
    shutil.rmtree(repo, ignore_errors=True)


def test_forged_answers():
    repo = new_repo()
    for folder in (".dsc", ".aldc", ".blz"):
        for tool in ("Write", "Edit", "MultiEdit"):
            for p in (os.path.join(repo, folder, "answers.jsonl"), f"{folder}/answers.jsonl"):
                payload = write_payload(repo, p, '{"ref":"A-9","question":"x","answer":"No"}', tool)
                out = script(WRITE_SH, payload, repo) if BASH else py("write", payload, repo)
                if not is_deny(out):
                    check(f"forged: {tool} {p} denied", False, out)
                    break
    check("forged: Write/Edit/MultiEdit of answers.jsonl under .dsc/.aldc/.blz denied (abs + rel paths)",
          "forged: " not in " ".join(FAILS))
    out = py("write", write_payload(repo, os.path.join(repo, DIR, "answers.jsonl"), "x"), repo)
    check("forged: python write mode denies it too", is_deny(out), out)
    out = py("write", write_payload(repo, os.path.join(repo, "data", "answers.jsonl"), "x"), repo)
    check("forged: an answers.jsonl elsewhere is not touched", out == "", out)

    writes = [
        "echo '{\"ref\":\"A-9\"}' >> .dsc/answers.jsonl",
        "printf x > \"C:/GitHub/DSC GROUP/repo/.dsc/answers.jsonl\"",
        "echo x | tee -a .aldc/answers.jsonl",
        "sed -i 's/Yes/No/' .blz/answers.jsonl",
        "Add-Content -Path .dsc\\answers.jsonl -Value '{}'",
        "'{}' | Out-File -Append .dsc/answers.jsonl",
        "Set-Content .dsc/answers.jsonl ''",
        "python -c \"open('.dsc/answers.jsonl','a').write('{}')\"",
        "node -e \"require('fs').appendFileSync('.dsc/answers.jsonl','{}')\"",
        "cp /tmp/forged.jsonl .dsc/answers.jsonl",
        "mv forged.jsonl .aldc/answers.jsonl",
        "Copy-Item forged.jsonl -Destination .dsc/answers.jsonl",
    ]
    reads = [
        "cat .dsc/answers.jsonl",
        "Get-Content .dsc/answers.jsonl | Select-Object -Last 3",
        "grep A-3 .dsc/answers.jsonl 2>/dev/null",
        "python -c \"print(open('.dsc/answers.jsonl').read())\"",
        "cp .dsc/answers.jsonl /tmp/backup.jsonl",
        "echo hi > notes.txt",
        "tail -n 5 .dsc/answers.jsonl > /tmp/last.txt",
    ]
    missed = [c for c in writes if not is_deny(script(SHELL_SH, shell_payload(repo, c), repo) if BASH
                                                else py("shell", shell_payload(repo, c), repo))]
    check("forged: shell writes (>, >>, tee, sed -i, Out-File, Set-Content, Add-Content, python, node, cp, mv) denied",
          not missed, str(missed))
    wrong = [c for c in reads if (script(SHELL_SH, shell_payload(repo, c, "PowerShell"), repo) if BASH
                                  else py("shell", shell_payload(repo, c, "PowerShell"), repo))]
    check("forged: reading answers.jsonl (and unrelated writes) allowed", not wrong, str(wrong))
    shutil.rmtree(repo, ignore_errors=True)

    repo = new_repo()
    put_answers(repo, [{"ref": "A-1", "question": "q", "answer": "Yes"}])

    def shell(cmd, cwd=repo, tool="Bash"):
        payload = shell_payload(cwd, cmd, tool)
        return script(SHELL_SH, payload, cwd) if BASH else py("shell", payload, cwd)
    sneaky = [
        "cd .dsc && echo '{\"ref\":\"A-9\"}' >> answers.jsonl",
        "cd .aldc; printf x > answers.jsonl",
        "pushd .blz && tee -a answers.jsonl < /tmp/x",
        "f=.dsc/answers.jsonl; echo x >> $f",
        "f=\"$PWD/.dsc/answers.jsonl\"; cp /tmp/forged.jsonl \"$f\"",
        "$f = '.dsc/answers.jsonl'; '{}' | Add-Content $f",
        "$p = Join-Path .dsc 'answers.jsonl'; Set-Content -Path $p -Value ''",
    ]
    missed = [c for c in sneaky if not is_deny(shell(c))]
    check("forged: cd into .dsc/.aldc/.blz and variables holding the path denied", not missed, str(missed))
    sub = os.path.join(repo, DIR)
    bare = ["echo x >> answers.jsonl", "cp /tmp/f.jsonl answers.jsonl"]
    missed = [c for c in bare if not is_deny(shell(c, cwd=sub))]
    check("forged: bare answers.jsonl target in a repo that holds an answers file denied", not missed, str(missed))
    still = ["cat answers.jsonl", "grep A-1 answers.jsonl", "tail -n 5 answers.jsonl > /tmp/last.txt",
             "jq -c . answers.jsonl", "Get-Content answers.jsonl -Tail 3"]
    wrong = [c for c in still if shell(c, cwd=sub)]
    check("forged: reading a bare answers.jsonl (cat, grep, jq, Get-Content) still allowed", not wrong, str(wrong))
    shutil.rmtree(repo, ignore_errors=True)
    other = new_repo()
    out = shell("echo x >> answers.jsonl", cwd=other)
    check("forged: bare answers.jsonl in a repo without answers files is not touched", out == "", out)
    shutil.rmtree(other, ignore_errors=True)


POLARITY = [
    ("Should the PDF export be left out of this requirement?", "Yes, exclude it", "exclude"),
    ("Should the PDF export be left out of this requirement?", "No, keep it", "include"),
    ("Should the PDF export be left out of this requirement?", "Yes", "exclude"),
    ("Should the PDF export be left out of this requirement?", "No", "include"),
    ("Should the PDF export be part of this work?", "Yes", "include"),
    ("Should the PDF export be part of this work?", "No", "exclude"),
    ("Should the PDF export be part of this work?", "No, not now", "exclude"),
    ("Should the PDF export be part of this work?", "Yes, it must be included", "include"),
    ("Do we need to support Excel import?", "Exclude it", "exclude"),
    ("Do we need to support Excel import?", "Include it", "include"),
    ("Should we skip the e-mail notification?", "Sure", "exclude"),
    ("Should we skip the e-mail notification?", "Nope", "include"),
    ("Includiamo l'esportazione Excel?", "S\u00ec", "include"),
    ("Includiamo l'esportazione Excel?", "No", "exclude"),
    ("Includiamo l'esportazione Excel?", "Escludi, la fanno a mano", "exclude"),
    ("Lasciamo fuori la stampa PDF da questo requisito?", "S\u00ec", "exclude"),
    ("Lasciamo fuori la stampa PDF da questo requisito?", "No, mantienila", "include"),
    ("Lasciamo fuori la stampa PDF da questo requisito?", "No", "include"),
    ("Escludiamo l'invio PEC?", "Certo", "exclude"),
    ("Va gestita anche la valuta estera?", "Non includere", "exclude"),
    ("Va gestita anche la valuta estera?", "Includi", "include"),
    ("Should failed exports go to a dead-letter queue?", "Yes", None),
    ("Should we include the PDF export or leave it out?", "Yes", None),
    ("Should the PDF export be part of this work?", "Maybe, ask the customer", None),
    ("Should the PDF export be part of this work?", "", None),
]


def test_polarity():
    sys.dont_write_bytecode = True
    sys.path.insert(0, HERE)
    import spec_guard
    wrong = [(q, a, want, spec_guard.decision(a, q)) for q, a, want in POLARITY
             if spec_guard.decision(a, q) != want]
    check(f"polarity: {len(POLARITY)} question/answer pairs (EN+IT) decided right", not wrong, str(wrong))
    check("polarity: is_exclusion follows the decision",
          spec_guard.is_exclusion("Yes", "Should the PDF export be left out?")
          and not spec_guard.is_exclusion("No", "Should the PDF export be left out?"))

    repo = new_repo()
    put_answers(repo, [
        {"ref": "A-1", "question": "Should the PDF export be left out of this requirement?", "answer": "Yes, exclude it"},
        {"ref": "A-2", "question": "Should the Excel export be left out of this requirement?", "answer": "No, keep it"},
        {"ref": "A-3", "question": "Should the CSV export happen nightly?", "answer": "Yes"},
    ])
    put_spec(repo, spec_text(excluded="| PDF export | user decision | A-1 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("polarity gate: 'left out?' + 'Yes, exclude it' is an exclusion", out == "", out)
    put_spec(repo, spec_text(excluded="| Excel export | user decision | A-2 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("polarity gate: 'left out?' + 'No, keep it' denied", is_deny(out) and "does not exclude" in out, out)
    put_spec(repo, spec_text(excluded="| CSV export | user decision | A-3 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("polarity gate: unclear answer denied, asks again with Include it / Exclude it",
          is_deny(out) and "does not clearly exclude" in out and "Include it" in out and "Exclude it" in out, out)
    shutil.rmtree(repo, ignore_errors=True)


def test_write_check_fast_path():
    """write_check.sh decides the path in bash: python starts only for spec/plan/architecture files."""
    if not BASH:
        return
    t = tempfile.mkdtemp(prefix="specguard-fast-")
    os.makedirs(os.path.join(t, "spec-guard"))
    shutil.copy(WRITE_SH, os.path.join(t, "spec-guard", "write_check.sh"))
    if os.path.isdir(os.path.join(HERE, "..", "python")):
        shutil.copytree(os.path.join(HERE, "..", "python"), os.path.join(t, "python"))
    marker = os.path.join(t, "started").replace("\\", "/")
    with open(os.path.join(t, "spec-guard", "spec_guard.py"), "w") as h:
        h.write(f"open({marker!r}, 'a').write('x')\n")
    ws = os.path.join(t, "spec-guard", "write_check.sh")
    for p in ("src/Page.cs", "README.md", "x.spec.md.bak"):
        script(ws, write_payload(t, p, "x"), t)
    check("write_check.sh: other paths exit before python", not os.path.exists(marker))
    for p in ("a/b.spec.md", "a/b.PLAN.md", "a/b.architecture.md"):
        script(ws, write_payload(t, p, "x"), t)
    n = len(open(marker).read()) if os.path.exists(marker) else 0
    check("write_check.sh: spec/plan/architecture paths start python", n == 3, str(n))
    shutil.rmtree(t, ignore_errors=True)


def test_gate():
    repo = new_repo()
    put_answers(repo, [
        {"ref": "A-1", "question": "Should failed exports go to a dead-letter queue?", "answer": "Yes"},
        {"ref": "A-2", "question": "Should the PDF export be part of this work?", "answer": "No, not now"},
        {"ref": "A-3", "question": "Should automatic pick posting be part of this work?", "answer": "Yes, it must be included"},
        {"ref": "A-4", "question": "Includiamo l'esportazione Excel?", "answer": "Escludi, la fanno a mano"},
    ])
    rel = "requirements/in-progress/0042-export/0042-export.spec.md"

    put_spec(repo, spec_text(questions="| Q-01 | Dead-letter retention? | Storage | | |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan")
    check("gate: open Open Questions row denies", is_deny(out) and "Q-01" in out, out)
    out = gate(repo, CONDUCTOR.split(":")[-1], "Run the plan")
    check("gate: bare conductor name denied too", is_deny(out), out)
    for sub in FOREIGN:
        out = py("gate", task_payload(repo, sub, f"Run {rel}"), repo)
        check(f"gate: the other plugin's agent {sub} is not gated here", out == "", out)

    put_spec(repo, spec_text(questions="| Q-01 | Dead-letter queue? | Storage | Yes | A-1 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: answered row with recorded ref passes", out == "", out)

    put_spec(repo, spec_text(questions="| Q-01 | Dead-letter queue? | Storage | Yes | A-999 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: Open Questions with made-up ref A-999 denied", is_deny(out) and "A-999" in out, out)

    put_spec(repo, spec_text(excluded="| PDF export | user decision | A-999 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: Excluded row with made-up ref A-999 denied", is_deny(out) and "A-999" in out, out)

    put_spec(repo, spec_text(excluded="| PDF export | user decision | |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: Excluded row without ref denied", is_deny(out) and "PDF export" in out, out)

    put_spec(repo, spec_text(excluded="| Currency conversion | user decision | A-1 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: Excluded row whose answer is about something else denied", is_deny(out) and "not about this part" in out, out)

    put_spec(repo, spec_text(excluded="| Automatic pick posting | user decision | A-3 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: Excluded row citing an answer that says include ('Yes, it must be included') denied",
          is_deny(out) and "does not exclude" in out, out)

    put_spec(repo, spec_text(excluded="| PDF export | user decision | A-2 |\n| Esportazione Excel | utente | A-4 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: Excluded rows with real exclude answers (EN 'No, not now', IT 'Escludi') pass", out == "", out)

    put_spec(repo, spec_text(coverage="| Export invoices as XML | §3.1 |\n| PDF export | Excluded (A-2) |\n",
                             excluded="| PDF export | user decision | A-2 |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: coverage cell 'Excluded (A-2)' with recorded ref passes", out == "", out)
    put_spec(repo, spec_text(coverage="| Export invoices as XML | §3.1 |\n| PDF export | Excluded (A-999) |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: coverage cell 'Excluded (A-999)' denied", is_deny(out) and "A-999" in out, out)

    put_spec(repo, spec_text(coverage="| Export invoices as XML | §3.1 |\n| Retry and dead-letter | |\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: empty coverage cell denied", is_deny(out) and "Retry and dead-letter" in out, out)

    put_spec(repo, spec_text(body="Retry comes in phase 2.\n"))
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("gate: deferral wording alone does not deny", out == "", out)

    put_spec(repo, spec_text(questions="| Q-01 | Dead-letter retention? | Storage | | |\n"))
    out = gate(repo, DEVELOPER, f"Implement {rel} section 3")
    check("gate: developer with a spec path denied on open row", is_deny(out), out)
    out = gate(repo, DEVELOPER, "Fix the typo in the export page")
    check("gate: developer without a spec path passes", out == "", out)
    out = gate(repo, "Explore", f"Read {rel}")
    check("gate: other agents pass", out == "", out)

    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821", extra={"SPEC_GUARD_TEST_CRASH": "1"})
    check("gate: internal error asks (never a silent allow)", is_ask(out) and "failed" in out, out)
    shutil.rmtree(repo, ignore_errors=True)


def test_gate_paths():
    base = tempfile.mkdtemp(prefix="specguard paths ")
    repo = os.path.join(base, "DSC GROUP", "Business Central", "repo")
    os.makedirs(repo)
    if GIT:
        subprocess.run([GIT, "-c", "init.defaultBranch=main", "init", "-q", repo], env=ENV)
        subprocess.run([GIT, "checkout", "-q", "-b", "feature/0042-export"], cwd=repo, env=ENV)
    if PLUGIN == "bc":
        open(os.path.join(repo, "app.json"), "w").write("{}")
    open_q = spec_text(questions="| Q-01 | Dead-letter retention? | Storage | | |\n")
    sp = put_spec(repo, open_q)
    put_spec(repo, spec_text(branch="feature/other"), req="0050-other")
    fwd = sp.replace("\\", "/")
    forms = {
        "quoted": f'Run the plan for "{sp}"',
        "backticked": f"Run the plan for `{fwd}` now",
        "unquoted with spaces": f"Run the plan for {fwd} section 3",
        "backslash": f"Spec: {sp}",
    }
    if os.name == "nt" and len(fwd) > 2 and fwd[1] == ":":
        forms["/c/ form"] = f"Spec at /{fwd[0].lower()}{fwd[2:]} please"
    other = os.path.join(base, "elsewhere")
    os.makedirs(other)
    for name, prompt in forms.items():
        out = py("gate", task_payload(other, CONDUCTOR, prompt), other)
        check(f"gate paths: {name} spec path with spaces resolved and gated", is_deny(out) and "Q-01" in out, out)
        out = py("gate", task_payload(other, DEVELOPER, prompt), other)
        check(f"gate paths: developer with {name} path gated", is_deny(out), out)

    out = py("gate", task_payload(repo, CONDUCTOR, "Run the plan"), repo)
    check("gate paths: two specs, Branch line selects this branch's spec", is_deny(out) and "0042-export" in out, out)
    if GIT:
        subprocess.run([GIT, "checkout", "-q", "-b", "feature/none"], cwd=repo, env=ENV)
        out = py("gate", task_payload(repo, CONDUCTOR, "Run the plan"), repo)
        check("gate paths: several specs, none named or on this branch -> ask listing them",
              is_ask(out) and "0042-export" in out and "0050-other" in out, out)
    out = py("gate", task_payload(repo, CONDUCTOR, "Run requirements/in-progress/9999-gone/9999-gone.spec.md"), repo)
    check("gate paths: named spec that does not exist -> ask (never gate another spec)",
          is_ask(out) and "9999-gone" in out, out)
    shutil.rmtree(base, ignore_errors=True)


def test_old_format():
    repo = new_repo()
    put_spec(repo, old_spec_text())
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821", session="old-1")
    check("old format: launch allowed with the migrate note",
          not is_deny(out) and not is_ask(out) and "old template" in out and SPEC_CMD in out, out)
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821", session="old-1")
    check("old format: note only once per spec per session", out == "", out)
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821", session="old-2")
    check("old format: note again in a new session", "old template" in out, out)
    shutil.rmtree(repo, ignore_errors=True)


def test_blazor_layout():
    if PLUGIN != "blz":
        return
    repo = new_repo()
    shutil.rmtree(os.path.join(repo, "requirements", "in-progress"))
    put_spec(repo, spec_text(questions="| Q-01 | Retention? | Storage | | |\n"), in_progress=False)
    out = gate(repo, CONDUCTOR, "Run the plan")
    check("blazor: spec in requirements/{req}/ located and gated", is_deny(out) and "Q-01" in out, out)
    cmd = open(os.path.join(PLUGIN_ROOT, "commands", "blazor-spec-create.md"), encoding="utf-8").read()
    check("blazor: spec skeleton has a **Branch:** header line", "**Branch:** `{branch}`" in cmd)
    shutil.rmtree(repo, ignore_errors=True)


def test_templates_clean():
    files = glob.glob(os.path.join(PLUGIN_ROOT, "docs", "templates", "*.md")) + \
        glob.glob(os.path.join(PLUGIN_ROOT, "commands", "*spec-create.md"))
    hits = []
    for f in files:
        out = subprocess.run([sys.executable, os.path.join(HERE, "spec_guard.py"), "check", f, "--plugin", PLUGIN],
                             capture_output=True, text=True, env=ENV).stdout
        hits += [f"{os.path.basename(f)}: {l}" for l in out.splitlines() if l.startswith("deferral-wording")]
    check(f"templates: zero deferral hits over {len(files)} templates and spec-create skeleton", not hits and files,
          "; ".join(hits))


def test_run_guard():
    if PLUGIN != "bc" or not BASH:
        return
    repo = new_repo()
    live = tempfile.mkdtemp(prefix="specguard-live-")
    extra = {"ALDC_LIVE_DIR": live}
    put_spec(repo, spec_text(issue=False, questions="| Q-01 | Dead-letter queue? | Storage | Yes | A-1 |\n"))
    put_answers(repo, [{"ref": "A-1", "question": "Dead-letter queue?", "answer": "Yes"}])
    out = script(RUN_GUARD, task_payload(repo, CONDUCTOR, "Run the plan"), repo, extra)
    check("run_guard: complete spec without BC Issue still asks for the Issue", is_deny(out) and "Business Central Issue" in out, out)
    put_spec(repo, spec_text(questions="| Q-01 | Dead-letter queue? | Storage | Yes | A-1 |\n"))
    out = script(RUN_GUARD, task_payload(repo, CONDUCTOR, "Run the plan"), repo, extra)
    check("run_guard: complete spec with BC Issue passes", out == "", out)
    put_spec(repo, old_spec_text())
    out = script(RUN_GUARD, task_payload(repo, CONDUCTOR, "Run the plan", session="rg-old"), repo, extra)
    check("run_guard: old-format note is printed with the allow", "old template" in out and not is_deny(out), out)
    for sub in FOREIGN:
        out = script(RUN_GUARD, task_payload(repo, sub, "Run requirements/in-progress/0042-export/0042-export.spec.md"), repo, extra)
        check(f"run_guard: {sub} is not bc-dev's agent -> silent", out == "", out)
    out = script(RUN_GUARD, task_payload(repo, CONDUCTOR, "Run the plan"), repo, dict(extra, SPEC_GUARD_TEST_CRASH="1"))
    check("run_guard: spec gate crash -> ask", is_ask(out), out)

    tools = tempfile.mkdtemp(prefix="specguard-tools-")
    for d in ("issue", "spec-guard", "python"):
        shutil.copytree(os.path.join(HERE, "..", d), os.path.join(tools, d),
                        ignore=shutil.ignore_patterns("__pycache__", "fixtures"))
    os.makedirs(os.path.join(tools, "metrics"))
    log = os.path.join(tools, "events.log").replace("\\", "/")
    with open(os.path.join(tools, "metrics", "hook_event.sh"), "w", newline="\n") as h:
        h.write(f'hook_event() {{ printf "%s\\n" "$*" >> "{log}"; }}\n')
    put_spec(repo, spec_text(issue=False, questions="| Q-01 | Dead-letter queue? | Storage | Yes | A-1 |\n"))
    payload = task_payload(repo, CONDUCTOR, "Run the plan")
    out = script(os.path.join(tools, "issue", "run_guard.sh"), payload, repo, extra)
    got = open(log).read().strip() if os.path.exists(log) else ""
    check("run_guard: BC-Issue deny emits hook_event issue-run-guard deny no-bc-issue <inputChars>",
          is_deny(out) and got.startswith("issue-run-guard deny no-bc-issue ") and got.split()[-1].isdigit()
          and int(got.split()[-1]) > 0, got)
    shutil.rmtree(tools, ignore_errors=True)
    shutil.rmtree(repo, ignore_errors=True)
    shutil.rmtree(live, ignore_errors=True)


def test_fixtures():
    """Deterministic stand-in for the spec-completeness eval: a complete and a deferring spec."""
    fx = os.path.join(HERE, "fixtures")
    good = open(os.path.join(fx, "complete.spec.md"), encoding="utf-8").read()
    bad = open(os.path.join(fx, "deferring.spec.md"), encoding="utf-8").read()
    if PLUGIN != "bc":
        good = good.replace("**BC Issue:** 4821\n", "")
        bad = bad.replace("**BC Issue:** 4821\n", "")
    repo = new_repo()
    put_answers(repo, [
        {"ref": "A-1", "question": "How long are dead-letter entries kept?", "answer": "90 days"},
        {"ref": "A-2", "question": "Should the PDF copy of the invoice be part of this work?",
         "answer": "No, the portal renders its own"},
    ])
    sp = spec_path(repo)

    def write(payload):
        return script(WRITE_SH, payload, repo) if BASH else py("write", payload, repo)
    out = write(write_payload(repo, sp, good))
    check("fixture: complete spec saves silently", out == "", out)
    put_spec(repo, good)
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("fixture: complete spec launches", out == "", out)
    out = write(write_payload(repo, sp, bad))
    check("fixture: deferring spec warns on the wording, not on the Excluded table",
          all(w in out for w in ("'out of scope'", "'phase 2'", "'follow-up'", "'TBD'")) and "'MVP'" not in out
          and "permissionDecision" not in out, out)
    check("fixture: deferring spec save announces the launch denial", "will be denied" in out, out)
    put_spec(repo, bad)
    out = gate(repo, CONDUCTOR, "Run the plan. BC Issue: 4821")
    check("fixture: deferring spec launch denied with the rows",
          is_deny(out) and "Q-01" in out and "A-999" in out and "Dead-letter handling" in out, out)
    shutil.rmtree(repo, ignore_errors=True)


def main():
    print(f"spec guard self-test ({PLUGIN})")
    test_answers()
    test_write()
    test_forged_answers()
    test_write_check_fast_path()
    test_gate()
    test_polarity()
    test_gate_paths()
    test_old_format()
    test_blazor_layout()
    test_templates_clean()
    test_run_guard()
    test_fixtures()
    shutil.rmtree(STATE, ignore_errors=True)
    print(f"\n{len(FAILS)} failure(s)" if FAILS else "\nall passed")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
