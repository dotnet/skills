"""Collect bounded Actions evidence for the daily DevOps health report."""

import json
import os
import re
import subprocess
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from time import monotonic
from urllib.parse import urlencode

PAGE_SIZE = 100
MAX_PAGES = 100
FILTERED_RESULT_LIMIT = 1_000
MAX_SCOPE_BYTES = 16_000
EVALUATION_PATH = ".github/workflows/evaluation.yml"
COPILOT_CODE_REVIEW_PATH = "dynamic/copilot-pull-request-reviewer/copilot-pull-request-reviewer"


class Unavailable(Exception):
    pass


def pipeline_fingerprint(*parts):
    components = []
    for part in parts:
        if not isinstance(part, str) or not part.strip():
            raise Unavailable("finding component unavailable")
        slug = re.sub(r"[^a-z0-9._/()=-]+", "-", part.strip().lower())
        slug = re.sub(r"^[^a-z0-9]+", "", slug)
        components.append(slug or "name-" + sha256(part.encode()).hexdigest()[:12])
    fingerprint = ":".join(("pipeline", *components))
    if len(fingerprint) > 300:
        components = [
            slug[:59] + "-" + sha256(slug.encode()).hexdigest()[:12]
            if len(slug) > 72 else slug
            for slug in components
        ]
        fingerprint = ":".join(("pipeline", *components))
    return fingerprint


def timestamp(value):
    return datetime.fromisoformat(value)


def gh_api(endpoint, timeout):
    try:
        result = subprocess.run(
            ["gh", "api", endpoint], capture_output=True, check=True, timeout=timeout
        )
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        raise Unavailable(f"Actions API request failed ({type(error).__name__})") from error
    return json.loads(result.stdout)


def run_windows(api, endpoint, now, days):
    windows = {}
    seen = {}
    remaining = MAX_PAGES
    second = timedelta(seconds=1)

    def page_for(start, end, page):
        nonlocal remaining
        if not remaining:
            raise Unavailable("Actions run inventory reached the page limit")
        remaining -= 1
        created = f"{start:%Y-%m-%dT%H:%M:%SZ}..{end:%Y-%m-%dT%H:%M:%SZ}"
        query = urlencode({"created": created, "per_page": PAGE_SIZE, "page": page})
        return api(f"{endpoint}?{query}")

    def read_slice(start, end):
        response = page_for(start, end, 1)
        total = response["total_count"]
        if type(total) is not int or total < 0:
            raise Unavailable("invalid Actions run total")
        # A capped count is ambiguous. Split before paging and use disjoint seconds.
        if total >= FILTERED_RESULT_LIMIT:
            if start == end:
                raise Unavailable("Actions run count reached the cap within one second")
            middle = start + second * ((end - start) // second // 2)
            read_slice(middle + second, end)
            read_slice(start, middle)
            return
        rows = {}
        for page in range(1, max(1, (total + PAGE_SIZE - 1) // PAGE_SIZE) + 1):
            if page != 1:
                response = page_for(start, end, page)
            if response["total_count"] != total:
                raise Unavailable("Actions run count changed during pagination")
            for row in response["workflow_runs"]:
                created = timestamp(row["created_at"])
                if not start <= created <= end or type(row["id"]) is not int or row["id"] < 1:
                    raise Unavailable("Actions run fell outside the requested slice")
                rows[row["id"]] = row
        if len(rows) != total or rows.keys() & seen.keys():
            raise Unavailable("Actions run pages did not contain the expected distinct runs")
        seen.update(rows)

    end = now
    for day in sorted(days):
        start = now - timedelta(days=day)
        try:
            read_slice(start, end)
        except (Unavailable, KeyError, TypeError, ValueError) as error:
            print(f"::warning::Actions run inventory incomplete: {type(error).__name__}", file=sys.stderr)
            reason = str(error) if isinstance(error, Unavailable) else "invalid Actions run inventory"
            return windows, reason
        windows[day] = sorted(
            seen.values(), key=lambda row: (timestamp(row["created_at"]), row["id"]), reverse=True
        )
        end = start - second
    return windows, None


def get_jobs(api, base, run):
    rows = {}
    total = None
    run_id, attempt = run["id"], run["run_attempt"]
    if type(run_id) is not int or type(attempt) is not int or min(run_id, attempt) < 1:
        raise Unavailable("invalid run ID or attempt")
    for page in range(1, MAX_PAGES + 1):
        response = api(
            f"{base}/runs/{run_id}/attempts/{attempt}/jobs?per_page={PAGE_SIZE}&page={page}"
        )
        jobs = response["jobs"]
        if total is None:
            total = response["total_count"]
        if total != response["total_count"]:
            raise Unavailable("job count changed during pagination")
        for job in jobs:
            rows[job["id"]] = job
        if len(rows) == total:
            return rows.values()
        if len(jobs) < PAGE_SIZE or len(rows) > total:
            break
    raise Unavailable("incomplete job inventory")


def run_minutes(run):
    if run["status"] != "completed" or not run["run_started_at"]:
        return None
    seconds = (timestamp(run["updated_at"]) - timestamp(run["run_started_at"])).total_seconds()
    if seconds < 0:
        raise Unavailable("negative duration")
    return seconds / 60


def bucket(count, total, warning, critical):
    if count * 100 > total * critical:
        return "critical"
    if count * 100 > total * warning:
        return "warning"
    return None


def collect(api, repo, now):
    now = now.replace(microsecond=0)
    base = f"repos/{repo}/actions"
    eval_windows, eval_error = run_windows(api, f"{base}/workflows/evaluation.yml/runs", now, (1, 14))
    repo_windows, repo_error = run_windows(api, f"{base}/runs", now, (1, 7))
    summary = {"version": 1, "as_of": now.isoformat(), "scopes": {}}
    scopes = summary["scopes"]
    jobs_cache = {}

    def jobs_for(run):
        key = (run["id"], run["run_attempt"])
        if key not in jobs_cache:
            try:
                jobs_cache[key] = get_jobs(api, base, run)
            except (Unavailable, KeyError, TypeError, ValueError) as error:
                jobs_cache[key] = Unavailable(f"job inventory incomplete for run {run['id']}")
                print(f"::warning::{jobs_cache[key]} ({type(error).__name__})", file=sys.stderr)
        if isinstance(jobs_cache[key], Unavailable):
            raise jobs_cache[key]
        return jobs_cache[key]

    def url(run):
        return f"https://github.com/{repo}/actions/runs/{run['id']}"

    def workflow_path(run):
        path = run.get("path")
        if not isinstance(path, str) or not path.strip():
            raise Unavailable("workflow path unavailable")
        return path.partition("@")[0]

    def is_evaluation(run):
        return workflow_path(run) == EVALUATION_PATH

    def workflow_identity(run):
        # Run names can embed dynamic run-name values; the ref-free path is unique per workflow.
        path = workflow_path(run)
        reserved = {EVALUATION_PATH: "evaluation", COPILOT_CODE_REVIEW_PATH: "copilot-code-review"}
        if path in reserved:
            return reserved[path]
        identity = path.removeprefix(".github/workflows/")
        if not identity or identity.endswith("/"):
            raise Unavailable("workflow path unavailable")
        # Keep distinct paths distinct when fingerprint slugging would be lossy.
        digest = sha256(path.encode()).hexdigest()[:8]
        if pipeline_fingerprint(identity) != "pipeline:" + identity:
            identity = pipeline_fingerprint(identity).removeprefix("pipeline:") + "-" + digest
        # Publishers give these identities special severity; only the canonical paths may use them.
        if identity == "evaluation" or identity.startswith("copilot-code-review"):
            identity = f"workflow-{identity}-{digest}"
        return identity

    def job_findings(runs, outcomes, workflow_name=None):
        findings = {}
        is_failure = outcomes == {"failure"}
        for run in runs:
            if run["head_branch"] != "main" or run["conclusion"] not in outcomes:
                continue
            workflow = workflow_name or workflow_identity(run)
            jobs = jobs_for(run)
            if (run["conclusion"] == "cancelled"
                    and all(job["started_at"] is None for job in jobs)):
                matched = [{"name": "workflow", "conclusion": "cancelled"}]
            else:
                matched = [job for job in jobs if job["conclusion"] in outcomes]
            if not matched:
                raise Unavailable("matching job identity unavailable")
            for job in matched:
                name = job["name"]
                if not isinstance(name, str) or not name.strip():
                    raise Unavailable("job name unavailable")
                # GitHub appends the matrix values to the job display name.
                name = re.sub(r" \([^()]*,[^()]*\)$", "", name)
                steps = ()
                if is_failure:
                    steps = [step["name"] for step in job["steps"] if step["conclusion"] == "failure"]
                    if not steps:
                        raise Unavailable("failed step identity unavailable")
                for step in steps or (None,):
                    parts = (step, "failure") if is_failure else ("timeout",)
                    fingerprint = pipeline_fingerprint(workflow, name, *parts)
                    severity = "warning"
                    if fingerprint.startswith("pipeline:copilot-code-review"):
                        severity = "info"
                    elif is_failure and fingerprint.startswith("pipeline:evaluation:"):
                        severity = "critical"
                    findings.setdefault(fingerprint, {
                        "fingerprint": fingerprint, "severity": severity,
                        "workflow": workflow, "job": name, "step": step,
                        "conclusion": job["conclusion"], "url": url(run),
                    })
        return list(findings.values())

    def failure_rates(runs):
        counts = {}
        total = Counter()
        for run in runs:
            if run["head_branch"] == "main" and run["conclusion"] in ("success", "failure"):
                counts.setdefault(workflow_identity(run), Counter())[run["conclusion"]] += 1
                total[run["conclusion"]] += 1
        denominator = sum(total.values())
        return {"overall": total, "by_workflow": counts,
                "failure_rate": total["failure"] / denominator if denominator else None}

    def mean_eval_minutes(runs):
        durations = [(run, m) for run in runs if run["head_branch"] == "main"
                     and (m := run_minutes(run)) is not None]
        if not durations:
            raise Unavailable("no completed main evaluation runs with duration")
        mean = sum(minutes for _, minutes in durations) / len(durations)
        severity = "critical" if mean > 55 else "warning" if mean > 50 else None
        return {"average_minutes": mean, "count": len(durations), "bucket": severity,
                "finding": {"fingerprint": f"resource:eval-duration:{severity}",
                            "severity": severity, "url": url(durations[0][0])} if severity else None}

    def eval_failures(runs):
        runs = [run for run in runs if run["status"] == "completed"]
        counts = Counter(run["conclusion"] for run in runs)
        failed = [run for run in runs if run["conclusion"] == "failure"]
        denominator = counts["failure"] + counts["success"]
        if not denominator:
            raise Unavailable("no successful or failed evaluation runs in window")
        severity = bucket(len(failed), denominator, 15, 30)
        return {
            "total": len(runs), "failed": len(failed), "success": counts["success"],
            "cancelled": counts["cancelled"], "failure_rate": len(failed) / denominator,
            "non_success_rate": (len(failed) + counts["cancelled"]) / len(runs),
            "by_event": Counter(run["event"] for run in failed),
            "failed_urls": [url(run) for run in failed[:5]], "common_failed_jobs": None,
            "bucket": severity,
            "finding": {"fingerprint": f"pipeline:evaluation:failure-rate:{severity}",
                        "severity": severity, "url": url(failed[0])} if severity else None,
        }

    def scheduled_cancellations(runs):
        scheduled = [run for run in runs if run["head_branch"] == "main"
                     and run["event"] == "schedule" and run["status"] == "completed"]
        if not scheduled:
            raise Unavailable("no scheduled evaluation runs in window")
        cancelled = [run for run in scheduled if run["conclusion"] == "cancelled"]
        severity = bucket(len(cancelled), len(scheduled), 30, 60)
        return {
            "total": len(scheduled), "cancelled": len(cancelled),
            "cancellation_rate": len(cancelled) / len(scheduled),
            "cancelled_url": url(cancelled[0]) if cancelled else None,
            "bucket": severity,
            "finding": {"fingerprint": f"pipeline:evaluation:schedule-cancellation:{severity}",
                        "severity": severity, "url": url(cancelled[0])} if severity else None,
        }

    def measure(scope, windows, day, error, calculate):
        try:
            if day not in windows:
                raise Unavailable(error)
            data = calculate(windows[day])
            if len(json.dumps(data)) > MAX_SCOPE_BYTES:
                raise Unavailable("compact evidence exceeded the scope size limit")
            scopes[scope] = {"status": "complete", "data": data}
        except (Unavailable, KeyError, TypeError, ValueError) as failure:
            reason = str(failure) if isinstance(failure, Unavailable) else "invalid Actions data"
            print(f"::warning::{scope} unavailable: {reason}", file=sys.stderr)
            scopes[scope] = {"status": "unavailable", "reason": reason}

    def measure_eval_day(scope, calculate):
        if 1 in eval_windows:
            measure(scope, eval_windows, 1, eval_error, calculate)
        else:
            measure(scope, repo_windows, 1, repo_error,
                    lambda runs: calculate([run for run in runs if is_evaluation(run)]))

    measure("P5", eval_windows, 1, eval_error, eval_failures)
    measure_eval_day("P6", scheduled_cancellations)
    measure("P3", eval_windows, 14, eval_error, mean_eval_minutes)
    measure("P4", repo_windows, 7, repo_error, failure_rates)
    measure("U1", repo_windows, 1, repo_error,
            lambda runs: {"hours": sum(run_minutes(run) or 0 for run in runs) / 60})
    measure("U2", eval_windows, 1, eval_error, lambda runs: {"count": len(runs)})
    measure_eval_day("P1-evaluation", lambda runs: job_findings(runs, {"failure"}, "evaluation"))
    measure("P1-other", repo_windows, 1, repo_error,
            lambda runs: job_findings((run for run in runs if not is_evaluation(run)), {"failure"}))
    measure("P2", repo_windows, 1, repo_error,
            lambda runs: job_findings(runs, {"cancelled", "timed_out"}))
    p5 = scopes["P5"].get("data")
    if p5 and p5["bucket"]:
        # Job enrichment is not an input to the run-level failure rate.
        counts_by_job = Counter()
        try:
            for run in eval_windows[1]:
                if run["status"] == "completed" and run["conclusion"] == "failure":
                    counts_by_job.update({job["name"] for job in jobs_for(run)
                                          if job["conclusion"] == "failure"})
        except (Unavailable, KeyError, TypeError) as error:
            print(f"::warning::P5 job details unavailable ({type(error).__name__})", file=sys.stderr)
        else:
            common = counts_by_job.most_common(5)
            if len(json.dumps(common)) <= 2_000:
                p5["common_failed_jobs"] = common
    return summary


if __name__ == "__main__":
    repository = os.environ["GITHUB_REPOSITORY"]
    if not re.fullmatch(r"[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+", repository):
        raise SystemExit("Invalid GITHUB_REPOSITORY")
    output = Path(sys.argv[1])
    output.parent.mkdir(parents=True, exist_ok=True)
    deadline = monotonic() + 240

    def bounded_api(endpoint):
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise Unavailable("Actions collection reached the time limit")
        return gh_api(endpoint, min(20, remaining))

    output.write_text(json.dumps(collect(bounded_api, repository, datetime.now(timezone.utc)),
                                 indent=2) + "\n", encoding="utf-8")
