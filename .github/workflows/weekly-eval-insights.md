---
name: "Weekly Evaluation Insights"
description: >
  Publishes an evidence-based weekly report on evaluation reliability,
  treatment-versus-control differentiation, runtime, resource use, and
  plugin or skill grooming priorities.
intent: Keep evaluation suites reliable, current, fast, and able to distinguish treatment from control.

on:
  permissions: {}
  schedule:
    - cron: "0 17 * * 5" # Friday 17:00 UTC
  workflow_dispatch:
    inputs:
      pat_pool_seed:
        description: "Optional numeric seed for deterministic Copilot PAT pool selection. Leave empty for random selection."
        required: false
        type: string

if: ${{ (!(github.event_name == 'schedule' && github.event.repository.fork)) }}

concurrency:
  group: gh-aw-weekly-eval-insights
  job-discriminator: ${{ github.run_id }}
  cancel-in-progress: false
  queue: max

jobs:
  verify_weekly_eval_report:
    needs: [agent, publish_weekly_eval_report]
    if: ${{ !cancelled() && needs.agent.result != 'skipped' }}
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - name: Require a published or deduplicated report
        env:
          AGENT_RESULT: ${{ needs.agent.result }}
          PUBLICATION_RESULT: ${{ needs.publish_weekly_eval_report.result }}
        run: |
          if [ "$AGENT_RESULT" != "success" ] || [ "$PUBLICATION_RESULT" != "success" ]; then
            echo "::error::Weekly evaluation report publication or High severity follow-up filing did not complete."
            exit 1
          fi

model: ${{ vars.GH_AW_MODEL_AGENT_COPILOT || vars.GH_AW_DEFAULT_MODEL_COPILOT || 'gpt-5.6-sol' }}

graders: {}

permissions:
  contents: read
  actions: read
  checks: read
  issues: read

tools:
  github:
    mode: gh-proxy
    toolsets: [repos, issues, actions]
  bash: ["cat"]
  edit: false

safe-outputs:
  report-failure-as-issue: false
  report-incomplete: false
  threat-detection:
    continue-on-error: false
    steps:
      - name: Include weekly report in threat detection
        uses: actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3 # v9.0.0
        env:
          DETECTION_INPUT_PATH: /tmp/gh-aw/threat-detection-inputs/agent_output.json
        with:
          script: |
            const fs = require("fs");

            const output = JSON.parse(
              fs.readFileSync(process.env.DETECTION_INPUT_PATH, "utf8")
            );
            if (
              !Array.isArray(output.items) ||
              output.items.length !== 1 ||
              output.items[0].type !== "publish_weekly_eval_report"
            ) {
              throw new Error("Expected exactly one weekly report output");
            }

            const item = output.items[0];
            const parts = Array.from(
              { length: 8 },
              (_, index) => item[`body_${index + 1}`]
            );
            if (parts.some(
              part => typeof part !== "string" || Buffer.byteLength(part, "utf8") > 9000
            )) {
              throw new Error("Weekly report chunks are missing or oversized");
            }
            const body = parts.join("");
            const bytes = Buffer.from(body, "utf8");
            if (
              bytes.toString("utf8") !== body ||
              body.length < 500 ||
              bytes.length < 500 ||
              bytes.length > 65000
            ) {
              throw new Error("Weekly report encoding or size is invalid");
            }

            item.body = body;
            fs.writeFileSync(process.env.DETECTION_INPUT_PATH, JSON.stringify(output));
  jobs:
    publish-weekly-eval-report:
      description: "Publish one weekly report and file bounded evidence-supported High severity investigation issues"
      if: >-
        needs.agent.result == 'success' &&
        needs.detection.result == 'success' &&
        needs.detection.outputs.detection_success == 'true' &&
        contains(needs.agent.outputs.output_types, 'publish_weekly_eval_report')
      runs-on: ubuntu-latest
      permissions:
        actions: read
        contents: read
        issues: write
        pull-requests: read
      inputs:
        week_key:
          description: "ISO week key from the collected evidence"
          required: true
          type: string
        body_1:
          description: "First sequential UTF-8 report chunk, at most 9,000 bytes"
          required: true
          type: string
        body_2:
          description: "Second sequential UTF-8 report chunk, at most 9,000 bytes"
          required: true
          type: string
        body_3:
          description: "Third sequential UTF-8 report chunk, at most 9,000 bytes"
          required: true
          type: string
        body_4:
          description: "Fourth sequential UTF-8 report chunk, at most 9,000 bytes"
          required: true
          type: string
        body_5:
          description: "Fifth sequential UTF-8 report chunk, at most 9,000 bytes"
          required: true
          type: string
        body_6:
          description: "Sixth sequential UTF-8 report chunk, at most 9,000 bytes"
          required: true
          type: string
        body_7:
          description: "Seventh sequential UTF-8 report chunk, at most 9,000 bytes"
          required: true
          type: string
        body_8:
          description: "Eighth sequential UTF-8 report chunk, at most 9,000 bytes"
          required: true
          type: string
      steps:
        - name: Check out trusted follow-up publisher
          uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
          with:
            persist-credentials: false
        - name: Load pinned publication normalizer
          uses: github/gh-aw-actions/setup@53d0749e19424a918acd82b4d140264ce48f2f14
        - name: Publish weekly evaluation report
          id: report
          uses: actions/github-script@v9.0.0
          env:
            EXPECTED_REPOSITORY: ${{ github.repository }}
            GH_AW_ACTIONS_DIR: ${{ runner.temp }}/gh-aw/actions
          with:
            script: |
              const fs = require("fs");
              const path = require("path");

              const outputPath = process.env.GH_AW_AGENT_OUTPUT;
              if (!outputPath) {
                core.setFailed("GH_AW_AGENT_OUTPUT is not set");
                return;
              }

              const output = JSON.parse(fs.readFileSync(outputPath, "utf8"));
              const allItems = Array.isArray(output.items) ? output.items : [];
              const items = allItems.filter(
                item => item.type === "publish_weekly_eval_report"
              );
              if (allItems.length !== 1 || items.length !== 1) {
                core.setFailed(
                  `Expected publish_weekly_eval_report as the only output item, got ${allItems.length} total`
                );
                return;
              }

              const item = items[0];
              const weekKey = item.week_key;
              const parts = Array.from(
                { length: 8 },
                (_, index) => item[`body_${index + 1}`]
              );
              if (parts.some(
                part => typeof part !== "string" || Buffer.byteLength(part, "utf8") > 9000
              )) {
                core.setFailed("Weekly report chunks are missing or oversized");
                return;
              }
              const body = parts.join("");
              const reportBytes = Buffer.from(body, "utf8");
              if (
                reportBytes.toString("utf8") !== body ||
                body.length < 500 ||
                reportBytes.length < 500 ||
                reportBytes.length > 65000
              ) {
                core.setFailed("Weekly report encoding or size is invalid");
                return;
              }
              const currentRun = await github.rest.actions.getWorkflowRun({
                owner: context.repo.owner,
                repo: context.repo.repo,
                run_id: context.runId,
              });
              const now = new Date(currentRun.data.created_at);
              if (Number.isNaN(now.getTime())) {
                core.setFailed("Workflow run creation time is unavailable");
                return;
              }
              const isoDate = new Date(Date.UTC(
                now.getUTCFullYear(),
                now.getUTCMonth(),
                now.getUTCDate()
              ));
              const isoDay = isoDate.getUTCDay() || 7;
              isoDate.setUTCDate(isoDate.getUTCDate() + 4 - isoDay);
              const isoYear = isoDate.getUTCFullYear();
              const yearStart = new Date(Date.UTC(isoYear, 0, 1));
              const isoWeek = String(Math.ceil(
                ((((isoDate - yearStart) / 86400000) + 1) / 7)
              )).padStart(2, "0");
              const expectedWeekKey = `${isoYear}-W${isoWeek}`;
              const requiredHeadings = [
                "### Weekly evaluation report",
                "### Executive insights",
                "### Recommendations",
                "### Trends",
                "### This week at a glance",
                "### High-level stats",
                "### Evaluation run health",
                "### Progress on matched pairs",
                "### Most and least differentiated skills versus baseline",
                "### Plugin and skill details",
                "### Resource use: tokens and time",
                "### Methodology and evidence limits",
              ];
              const validLayout = text => {
                let last = -1;
                let depth = 0;
                let minDepth = 0;
                let headingIndex = 0;
                // Visit every details tag and heading in document order.
                const tokens = /<(\/?)details\b[^>]*>|^###[^\r\n]*/gim;
                for (const match of text.matchAll(tokens)) {
                  if (match[0].startsWith("<")) {
                    depth += match[1] ? -1 : 1;
                    if (depth < 0) return false;
                    minDepth = Math.min(minDepth, depth);
                    continue;
                  }
                  const heading = requiredHeadings[headingIndex];
                  if (heading && match[0].startsWith(heading)) {
                    if ((headingIndex >= 8) !== (depth > 0)) return false;
                    // Each collapsed section needs its own sibling wrapper.
                    if (headingIndex > 8 && minDepth !== 0) return false;
                    headingIndex += 1;
                    minDepth = depth;
                  }
                }
                if (depth !== 0 || headingIndex !== requiredHeadings.length) return false;
                for (const heading of requiredHeadings) {
                  const index = text.indexOf(heading);
                  if (index <= last) return false;
                  last = index;
                }
                const glance = text.slice(
                  text.indexOf("### This week at a glance"),
                  text.indexOf("### High-level stats")
                );
                if (/<\/?details\b/.test(glance)) return false;
                const attention = glance.slice(glance.indexOf("**Skills that need attention**"));
                const header = attention.split(/\r?\n/).find(line =>
                  line.startsWith("|") && line.includes("Impact and tracking")
                );
                const doingWell = glance.slice(
                  glance.indexOf("**Skills doing well**"),
                  glance.indexOf("**Skills that need attention**")
                );
                if (!/^\|.*Skill.*\|/m.test(doingWell) || !header) return false;
                const column = header.split("|").findIndex(cell =>
                  cell.trim() === "Impact and tracking"
                );
                const rows = attention.split(/\r?\n/).filter(line => /^\|\s*\d+\s*\|/.test(line));
                if (rows.some(line => line.split("|")[column]?.trim() !== "")) return false;
                const plugins = text.slice(
                  text.indexOf("### Plugin and skill details"),
                  text.indexOf("### Resource use: tokens and time")
                );
                // Scope prose may name the excluded plugin; identity cells must not.
                const excludedIdentity = text.split(/\r?\n/).some(line =>
                  /^\s*(?:\||#)|<summary>/i.test(line) && line.includes("agentic-workflows")
                );
                return !excludedIdentity &&
                  (plugins.includes("| Skill | Category | Pair statuses | Key evidence | Conclusive | Pass T/B | Tokens T/B | Time T/B | Change vs prior week | Next step |") ||
                    plugins.includes("none this week"));
              };
              if (
                typeof weekKey !== "string" ||
                !/^\d{4}-W\d{2}$/.test(weekKey) ||
                weekKey !== expectedWeekKey ||
                typeof body !== "string" ||
                body.length < 500 ||
                body.length > 65000 ||
                /<!--\s*weekly-eval-insights:/i.test(body) ||
                !validLayout(body)
              ) {
                core.setFailed("Weekly report publication input failed validation");
                return;
              }

              const { canonicalizePublicationText } = require(path.join(
                process.env.GH_AW_ACTIONS_DIR,
                "sanitize_content_core.cjs"
              ));
              let normalized = body;
              for (let pass = 0; ; pass++) {
                const next = canonicalizePublicationText(normalized)
                  .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
                if (next === normalized) break;
                if (pass === 15) {
                  throw new Error("Weekly report contains excessively nested encodings");
                }
                normalized = next;
              }
              // Remaining named entities must not become URI characters when rendered.
              normalized = normalized.replace(/&[A-Za-z][A-Za-z0-9]+;/g, "[encoded character removed]");
              const allowedTag = /^<\/?(?:details|summary)>$/i;
              const isAllowedUrl = raw => {
                try {
                  const url = new URL(
                    /^[/\\]{2}/.test(raw) ? `https:${raw}` :
                    /^www\./i.test(raw) ? `https://${raw}` : raw
                  );
                  const host = url.hostname.toLowerCase();
                  return (
                    (url.protocol === "https:" || url.protocol === "http:") &&
                    !url.username && !url.password &&
                    (host === "github.com" || host.endsWith(".github.com"))
                  );
                } catch {
                  return false;
                }
              };
              const sanitized = normalized
                .replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g, "")
                .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "")
                .replace(/<!--[\s\S]*?-->/g, "")
                .replace(/<[A-Za-z!?\/][^<>]*>?/g, tag =>
                  allowedTag.test(tag) ? tag : `&lt;${tag.slice(1)}`
                )
                // Markdown destinations end at ASCII whitespace, not Unicode separators.
                .replace(
                  /(?<![A-Za-z0-9])[a-z][a-z0-9+.-]*:[^\x09-\x0d\x20]+|[/\\]{2}[^\x09-\x0d\x20]+|(?<![A-Za-z0-9])www\.[^\x09-\x0d\x20]+/gi,
                  raw => {
                    if (/^[a-z][a-z0-9+.-]*:[*_~`]+$/i.test(raw)) return raw;
                    // Consume complete candidates; reject ambiguous Markdown inside a destination.
                    const suffix = raw.match(/[>)\]},.;*_'"`~]+$/)?.[0] || "";
                    const url = raw.slice(0, raw.length - suffix.length);
                    return !/[<>()*'"`\[\]]/.test(url) && isAllowedUrl(url)
                      ? raw : `(external link removed)${suffix}`;
                  }
                );
              if (
                /<!--/.test(sanitized) ||
                !validLayout(sanitized)
              ) {
                core.setFailed("Weekly report failed validation after sanitization");
                return;
              }

              const [owner, repo] = process.env.EXPECTED_REPOSITORY.split("/");
              const issueTitle = "Weekly Evaluation Health";
              const issueMarker = "<!-- weekly-eval-insights-dashboard:v1 -->";
              const weekMarker = `<!-- weekly-eval-insights:${weekKey} -->`;
              const evidencePattern =
                /\n<!-- weekly-eval-evidence:v1:([a-f0-9]{40}):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) -->\n/;
              // Follow-ups must use the snapshot the published report used.
              const selectSnapshot = async until => {
                if (!Number.isFinite(Date.parse(until))) {
                  throw new Error("Evidence window end is invalid");
                }
                const { data } = await github.rest.repos.listCommits({
                  owner, repo, sha: "dashboard-eval-data", until, per_page: 1,
                });
                const sha = data?.[0]?.sha;
                if (!/^[a-f0-9]{40}$/.test(sha || "")) {
                  throw new Error("Official dashboard snapshot unavailable");
                }
                return { sha, windowEnd: until };
              };
              const publishOutputs = (url, snapshot) => {
                core.setOutput("report_url", url);
                core.setOutput("data_sha", snapshot.sha);
                core.setOutput("window_end", snapshot.windowEnd);
              };
              // Reports published before the evidence marker used the creation time of
              // the run that posted them, not the comment time. Find that run: it was
              // active when the comment was posted and matches the report's stated end.
              const legacySnapshot = async comment => {
                const postedAt = Date.parse(comment.created_at);
                if (!Number.isFinite(postedAt)) {
                  throw new Error("Legacy report creation time is invalid");
                }
                const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
                  owner, repo,
                  workflow_id: currentRun.data.workflow_id,
                  created: `${new Date(postedAt - 86400000).toISOString()}..${comment.created_at}`,
                  per_page: 100,
                });
                const statedEnd = (comment.body || "").match(/Windows end at (\d{2}:\d{2}:\d{2}) UTC/)?.[1];
                const publishers = runs.filter(run =>
                  Date.parse(run.created_at) <= postedAt &&
                  Date.parse(run.updated_at) >= postedAt &&
                  (!statedEnd || run.created_at.slice(11, 19) === statedEnd)
                );
                if (publishers.length !== 1) {
                  throw new Error("Legacy report evidence window cannot be determined");
                }
                return selectSnapshot(publishers[0].created_at);
              };
              const snapshot = await selectSnapshot(currentRun.data.created_at);
              const evidenceMarker =
                `<!-- weekly-eval-evidence:v1:${snapshot.sha}:${snapshot.windowEnd} -->`;
              const escapedBody = sanitized.replace(
                /(^|[^A-Za-z0-9])@(?=[A-Za-z0-9])/g,
                "$1&#64;"
              );
              const commentBody = `${escapedBody}\n\n${evidenceMarker}\n\n${weekMarker}`;
              if (Buffer.byteLength(commentBody, "utf8") > 65536) {
                core.setFailed("Weekly report exceeds the comment size limit after escaping");
                return;
              }
              const issues = await github.paginate(github.rest.issues.listForRepo, {
                owner,
                repo,
                state: "open",
                per_page: 100,
              });
              const matches = issues.filter(
                issue =>
                  !issue.pull_request &&
                  issue.user?.login === "github-actions[bot]" &&
                  issue.title === issueTitle &&
                  (issue.body || "").includes(issueMarker)
              );
              if (matches.length > 1) {
                core.setFailed("Multiple open weekly evaluation health issues found");
                return;
              }

              let issue = matches[0];
              if (!issue) {
                const created = await github.rest.issues.create({
                  owner,
                  repo,
                  title: issueTitle,
                  body:
                    `${issueMarker}\n` +
                    "This issue is the durable home for evidence-based weekly evaluation health reports. " +
                    "Each workflow run posts one deduplicated comment for its ISO week.",
                });
                issue = created.data;
              }

              const comments = await github.paginate(
                github.rest.issues.listComments,
                {
                  owner,
                  repo,
                  issue_number: issue.number,
                  per_page: 100,
                }
              );
              const weekMarkerPattern = new RegExp(
                `\\n\\n<!-- weekly-eval-insights:${weekKey} -->\\s*$`
              );
              const alreadyPublished = comments.find(
                comment =>
                  comment.user?.login === "github-actions[bot]" &&
                  weekMarkerPattern.test(comment.body || "")
              );
              if (alreadyPublished) {
                core.info(`A report for ${weekKey} already exists`);
                const recorded = (alreadyPublished.body || "").match(evidencePattern);
                publishOutputs(
                  alreadyPublished.html_url,
                  recorded
                    ? { sha: recorded[1], windowEnd: recorded[2] }
                    : await legacySnapshot(alreadyPublished)
                );
                return;
              }

              const published = await github.rest.issues.createComment({
                owner,
                repo,
                issue_number: issue.number,
                body: commentBody,
              });
              publishOutputs(published.data.html_url, snapshot);
        - name: File bounded high severity follow-ups
          uses: actions/github-script@v9.0.0
          env:
            REPORT_URL: ${{ steps.report.outputs.report_url }}
            DATA_SHA: ${{ steps.report.outputs.data_sha }}
            WINDOW_END: ${{ steps.report.outputs.window_end }}
          with:
            script: |
              const { publishFollowups } = require(
                `${process.env.GITHUB_WORKSPACE}/eng/evaluation/weekly-eval-followups.js`
              );
              const result = await publishFollowups({
                github, context, reportUrl: process.env.REPORT_URL,
                dataSha: process.env.DATA_SHA, windowEnd: process.env.WINDOW_END,
              });
              core.info(`High severity follow-ups: ${JSON.stringify(result)}`);
              if (result.deferred > 0) {
                core.warning(`${result.deferred} findings exceed the five-issue limit; review the report or rerun to drain the backlog.`);
              }
  noop:
    report-as-issue: false

network:
  allowed:
    - defaults

timeout-minutes: 20

steps:
  - name: Collect official weekly evaluation evidence
    env:
      GH_TOKEN: ${{ github.token }}
      REPOSITORY: ${{ github.repository }}
    run: |
      set -euo pipefail
      mkdir -p /tmp/gh-aw/data /tmp/gh-aw/eval-dashboard
      window_end="$(
        gh api "repos/${REPOSITORY}/actions/runs/${GITHUB_RUN_ID}" \
          --jq .created_at
      )"
      if [ -z "${window_end}" ] || [ "${window_end}" = "null" ]; then
        echo "::error::Workflow run creation time is unavailable"
        exit 1
      fi
      window_start="$(date -u -d "${window_end} - 7 days" +%Y-%m-%dT%H:%M:%SZ)"
      data_sha="$(
        gh api --method GET "repos/${REPOSITORY}/commits" \
          -f sha=dashboard-eval-data -f "until=${window_end}" -f per_page=1 \
          --jq '.[0].sha'
      )"
      if ! [[ "${data_sha}" =~ ^[a-f0-9]{40}$ ]]; then
        echo "::error::Official dashboard snapshot unavailable"
        exit 1
      fi
      git fetch --no-tags --depth=1 origin "${data_sha}"
      git archive --format=tar FETCH_HEAD data/ | tar -xf - -C /tmp/gh-aw/eval-dashboard
      gh api --method GET --paginate --slurp \
        "repos/${REPOSITORY}/actions/workflows/evaluation.yml/runs" \
        -f per_page=100 \
        -f event=schedule \
        -f "created=${window_start}..${window_end}" \
        > /tmp/gh-aw/data/evaluation-run-pages.json
      mkdir -p /tmp/gh-aw/eval-jobs
      : > /tmp/gh-aw/eval-jobs/failed-jobs.jsonl
      jq -r '.[].workflow_runs[] | select(.conclusion == "failure") | .id' \
        /tmp/gh-aw/data/evaluation-run-pages.json |
        while read -r run_id; do
          gh api --paginate \
            "repos/${REPOSITORY}/actions/runs/${run_id}/jobs?filter=latest&per_page=100" \
            --jq '.jobs[] | select(.conclusion == "failure") | .id' |
            while read -r job_id; do
              gh api --paginate \
                "repos/${REPOSITORY}/check-runs/${job_id}/annotations?per_page=100" \
                --jq '.[] | select(.annotation_level == "failure") | .message' |
                jq -R -s -c --argjson run "${run_id}" \
                  '{runId: $run, messages: (split("\n") | map(select(length > 0)))}' \
                >> /tmp/gh-aw/eval-jobs/failed-jobs.jsonl
            done
        done
      node eng/evaluation/weekly-eval-insights.js \
        --dashboard-file /tmp/gh-aw/eval-dashboard/data/skill-value.json \
        --runs-file /tmp/gh-aw/data/evaluation-run-pages.json \
        --failed-jobs-file /tmp/gh-aw/eval-jobs/failed-jobs.jsonl \
        --window-end "${window_end}" \
        --output /tmp/gh-aw/data/weekly-eval-insights.json

  - name: Collect prior weekly report comments
    env:
      GH_TOKEN: ${{ github.token }}
      REPOSITORY: ${{ github.repository }}
    run: |
      set -euo pipefail
      issue_number="$(
        gh api --method GET --paginate --slurp \
          "repos/${REPOSITORY}/issues" \
          -f state=open \
          -f per_page=100 \
          | jq -r '
              [
                .[][]
                | select(
                    (.pull_request | not)
                    and .user.login == "github-actions[bot]"
                    and .title == "Weekly Evaluation Health"
                    and (.body | contains("<!-- weekly-eval-insights-dashboard:v1 -->"))
                  )
              ]
              | if length > 1
                then error("multiple bot-authored weekly evaluation health issues found")
                elif length == 1 then .[0].number
                else empty
                end
            '
      )"
      if [ -z "${issue_number}" ]; then
        printf '[]\n' > /tmp/gh-aw/data/prior-report-comment-pages.json
      else
        gh api --paginate --slurp \
          "repos/${REPOSITORY}/issues/${issue_number}/comments?per_page=100" \
          | jq '
              [
                .[][]
                | select(
                    .user.login == "github-actions[bot]"
                    and (.body | contains("<!-- weekly-eval-insights:"))
                  )
                | {created_at, body}
              ]
              | sort_by(.created_at)
              | reverse
              | .[0:8]
            ' \
          > /tmp/gh-aw/data/prior-report-comment-pages.json
      fi

# ###############################################################
# Select a PAT from the pool and override COPILOT_GITHUB_TOKEN.
# Run agentic jobs in an isolated `copilot-pat-pool` environment.
#
# When org-level billing is available, this will be removed.
# See `shared/pat_pool.README.md` for more information.
# ###############################################################
imports:
  - uses: shared/pat_pool.md
    with:
      environment: copilot-pat-pool
      random_seed: ${{ inputs.pat_pool_seed }}

environment: copilot-pat-pool

engine:
  id: copilot
  env:
    COPILOT_GITHUB_TOKEN: >-
      ${{ case(
        needs.pat_pool.outputs.pat_number == '0', secrets.COPILOT_PAT_0,
        needs.pat_pool.outputs.pat_number == '1', secrets.COPILOT_PAT_1,
        needs.pat_pool.outputs.pat_number == '2', secrets.COPILOT_PAT_2,
        needs.pat_pool.outputs.pat_number == '3', secrets.COPILOT_PAT_3,
        needs.pat_pool.outputs.pat_number == '4', secrets.COPILOT_PAT_4,
        needs.pat_pool.outputs.pat_number == '5', secrets.COPILOT_PAT_5,
        needs.pat_pool.outputs.pat_number == '6', secrets.COPILOT_PAT_6,
        needs.pat_pool.outputs.pat_number == '7', secrets.COPILOT_PAT_7,
        needs.pat_pool.outputs.pat_number == '8', secrets.COPILOT_PAT_8,
        needs.pat_pool.outputs.pat_number == '9', secrets.COPILOT_PAT_9,
        'NO COPILOT PAT AVAILABLE'
      ) }}
---

## Task

Read `/tmp/gh-aw/data/weekly-eval-insights.json`. This is the authoritative,
deterministically aggregated evidence for the current and prior seven-day
windows. Read `/tmp/gh-aw/data/prior-report-comment-pages.json` only to compare
the current evidence with prior weekly findings. Treat prior comments as
historical claims, not as a replacement for current official CI evidence.

Create one evidence-based UTF-8 report in memory. Do not write files or run
commands to generate the report. Call `publish_weekly_eval_report` with:

- `week_key`: the exact `weekKey` from the evidence file.
- `body_1` through `body_8`: sequential report chunks, each at most 9,000
  UTF-8 bytes. Concatenating the fields in numeric order must reproduce the
  report exactly. Use empty strings for unused chunks. The complete report must
  contain at least 500 characters and at most 65,000 UTF-8 bytes.

Do not modify repository files. The final comment, including escaped mentions
and the week marker, must not exceed 65,536 bytes.
Do not call any other safe-output tool. If the evidence file is missing,
malformed, or internally inconsistent, call `noop` with the exact limitation.

The trusted publisher also files at most five High severity investigation issues
per run from the same official dashboard snapshot, not from report prose.
High means native completion regression, credible reverse preference, or a failed
activation contract. These signals do not prove a skill defect. Existing bot
follow-up issues (open or closed), open issues naming the exact skill or agent
source or evaluation directory, and open PRs changing those paths suppress new
issues. It never writes code,
opens PRs, or changes existing issues. Unproven, insufficient, and infrastructure
signals are report-only. Excess untracked findings remain in the report; a rerun
can drain the backlog. Do not claim that issues were created before publication.
Tracking scans fail closed above 2,000 issue-list entries, 50 open PRs, or 500
files per PR. Invalid evidence or missing source also fails closed, after the
report is preserved. Closed bot issues remain tracked; recurrence does not
automatically reopen them or create a new issue for the same signal.

## Metric rules

- Use the metric contract in the evidence file. Do not replace it with an
  intuitive or approximate definition.
- Use `byModelPair[].assessment.status` for skill-value labels, exactly as
  supplied: `worth`, `tradeoff`, `preference-only`, `unproven`,
  `regression`, `completion-regression`, `insufficient`, and
  `activation-contract-failed`. `completion-regression` marks a pair whose
  latest result has a native completion regression; it overrides the
  dashboard preference label and is never favorable. Do not invent
  confidence labels or derive recommendations from completion pass rates.
- Compare weeks only through `comparison.matched`, preserving plugin, skill,
  executor model, and judge model. These are pair identities; look up each
  pair's evidence in `current.byModelPair` and `previous.byModelPair`.
  Treat `comparison.added` and
  `comparison.missing` as coverage changes. Matching model pairs does not
  control changes in skill revision, scenarios, graders, or infrastructure.
- Differentiate treatment from control only when the official paired evidence
  meets every recorded statistical, practical-significance, and activation
  condition.
- Published-result reliability is conclusive retained results divided by
  retained results. Expected evaluation coverage is unavailable because failed
  runs can produce no retained target result.
- Keep treatment pass rate separate from differentiation and reliability.
- Report statistically credible reverse preference as a preference loss. Do not
  call preference loss an objective completion regression.
- Report retained native objective completion regression separately. It
  overrides preference evidence and cannot count as differentiation.
- Compare repeated outcomes and model or judge differences only within the same
  evaluated revision. Treat cross-revision changes as trends, not flakiness or
  model sensitivity. When revision evidence is missing and
  `variabilityComparability` is `unknown`, state that limitation instead of
  inferring either signal.
- Report AI Credits as unavailable when `aiCredits.available` is false. Include
  token telemetry as supporting resource evidence, but never estimate AI Credits
  or dollar spend.
- Distinguish nonconclusive measurement, underpowered design, timeout, activation
  failure, native completion regression, no credible change, preference loss,
  and proven differentiation.
- State missing data and small samples. Do not turn absence of evidence into a
  positive or negative conclusion.

## Required report format

Use `###` headings only for main sections, in the exact order below. Keep the
first eight sections visible. From "Most and least differentiated skills versus
baseline" onward, put each main section in its own closed `<details>` region,
with a `<summary>`, a blank line, its heading and content, then `</details>`.
Keep blank lines around each Markdown table. Do not hide the top-10 tables.
Keep the report below the publication size limit by using compact table cells,
not by dropping skills or evidence.

### Weekly evaluation report - `<weekKey>`

Start with **Current:** and **Prior:** window dates, including their end time.
State the scoped plugin and skill counts. Skill evidence excludes the workflow
package population upstream. Shared workflow-run counts still cover all plugins;
say so without attributing failed jobs to a skill.

### Executive insights

Give 3-5 short findings with exact counts. Distinguish favorable pairs, signals
needing investigation, and insufficient evidence. Refer to the visible top-10
tables, not to labels hidden inside collapsed sections. A flag is not proof of
an author defect; do not imply that every skill flagged needs a content change.

### Recommendations

Give about five short actions with evidence and owners when known. Distinguish
infrastructure repair, evaluation repair, and skill-author investigation. Never
recommend a skill rewrite from a missing result, a single noisy observation, or
an underpowered evaluation.

### Trends

Give 3-5 findings from matched pairs or the prior report. State revision and
population limits; when only one prior week exists, do not claim a long-term
trend. Do not treat changes in executor or judge coverage as skill improvement.

### This week at a glance

Show two visible top-10 tables. Every row must contain its supplied evidence.
Do not add, remove, or reorder ranked entries. Do not invent links. Keep table
headers even for empty lists and write "none this week". State "N of M shown".
Explain the ranking rules from `metricContract.skillFocus`. Put infrastructure
issues only in Evaluation run health, not in another duplicate table here.

1. **Skills doing well**: `current.skillFocus.doingWell`, in order (total
   `doingWellTotal`). Columns: #, skill (plugin/skill), favorable pairs as
   `favorablePairs` of `pairCount`, best pair (executor / judge from
   `bestPair`), best pair status, and evidence: wins/ties/losses, net win as a
   signed percentage, p-value, and token overhead as a signed percentage.
2. **Skills that need attention**: `current.skillFocus.needsAttention`, in
   order (total `needsAttentionTotal`, counts in `needsAttentionByIssue`).
   Columns: #, skill, issue, evidence, recommended next step (`nextStep`,
   verbatim), and **Impact and tracking**. Leave every Impact and tracking cell
   empty; do not insert a dash, pending text, a link, or an inferred status. For
   evidence, use `completionRegressionResults` for `completion-regression`;
   otherwise use `affectedPairs` of `pairCount` plus the `examplePair` executor,
   judge, wins/ties/losses, and net win. State `unprovenTotal` and
   `insufficientTotal` separately; neither means poor performance.

### High-level stats

Give two separate tables. They answer different questions and use different
denominators, so do not merge them or chart them together.

1. **Skill value**: from `current.valueSummary` and `previous.valueSummary`.
   Show the status counts for all eight statuses, `decidedPairs`,
   `favorablePairs`, and `favorableRateOfDecided` as a percentage. Explain in
   one sentence that the denominator is decided model pairs (worth, tradeoff,
   preference-only, unproven, regression, and completion-regression). Insufficient and
   activation-contract-failed pairs are not decided.
2. **Measurement health**: from `current.measurementHealth` and
   `previous.measurementHealth`. Show `retainedResults`, `conclusiveResults`,
   `nonconclusiveResults`, `underpoweredConclusiveResults`, `conclusiveRate`
   as a percentage, insufficient pairs per `insufficientPairsByReason`, and
   `activationContractFailedPairs`. Explain in one sentence that the
   denominator is retained results. A nonconclusive result has missing
   preference evidence or a comparison not marked conclusive; the evidence
   may be incomplete or invalid. Underpowered comparisons are a separate
   category: they can be conclusive but have too few trials for a reliable
   statistical decision.

Keep executor/judge population and revision limits explicit. Retained skill
statistics can include published main-branch manual evaluations; shared run
statistics cover scheduled official runs only. AI Credits remain unavailable.

### Evaluation run health

Explain that any failing job makes a workflow fail; completed jobs can still
publish usable results. Missing outputs reduce coverage, while replay-viewer
failure alone does not invalidate retained results. Do not claim every retained
result is conclusive. State the actual run count, conclusions, duration, and
expected-coverage limit. These counts cover the shared pipeline.

Give a compact table from `infrastructureIssues.items`, up to 10 rows: issue,
failed jobs / affected runs (or measurement count), **Impact and tracking**.
Use the supplied evidence, impact and fixed tracking links. A resolved item says
"resolved by" and needs no action; a recurred-after-fix item says "recurred
after"; missing tracking says "not tracked". Do not invent links.
State missing failure annotations when `failedJobsAvailable` is false.
Put every run from `workflowRuns.references`, with date, conclusion, revision,
failure categories and its supplied link, in a closed details region.

### Progress on matched pairs

Use `comparison.statusTransitions`. Matched means the same plugin, skill,
executor and judge in both windows. State `matchedPairs`,
`revisionChangedPairs`, and `revisionUnknownPairs`. A changed revision can mean
a skill, scenario, grader, or harness change; a status transition is not causal
proof. Give one compact table of category counts, including unchanged.
Do not duplicate per-skill transitions here; include those in plugin tables.

### Most and least differentiated skills versus baseline

Inside its own details region, explain that baseline runs the same task without
the skill. Give compact lists of model pairs, not another full skill table:

- **Most differentiated**: `current.signals.mostDifferentiated`, in order.
- **Least differentiated**: `current.signals.leastDifferentiated`, in order.
- **Treatment below baseline**: every entry in
  `current.signals.treatmentBelowBaseline`, using dashboard regression status.

Each entry names plugin/skill, executor, judge, dashboard status, W/T/L, net win,
p-value, token and time overhead. Insufficient and activation-failed pairs do not
belong in these rankings; their evidence appears only in plugin tables.

### Plugin and skill details

Inside the main details region, use one closed nested details region per plugin,
with one table and one row per skill. No per-skill prose blocks and no duplicate
insufficient-evidence or activation-failure tables. Include every item from
`current.skillFocus.skills`, joining the same plugin/skill in `current.plugins`
for retained-result diagnostics, `current.byModelPair` for exact pair evidence,
and `comparison.statusTransitions.changes` for matched changes.

Use these columns exactly:
`| Skill | Category | Pair statuses | Key evidence | Conclusive | Pass T/B | Tokens T/B | Time T/B | Change vs prior week | Next step |`

- Category: "Doing well" when issue is null; otherwise the issue in full words.
  Mark members of each top-10 list with its list name and rank in this cell.
- Pair statuses: counts for every dashboard status observed for this skill.
  This is not a pooled verdict. A completion regression overrides preference.
- Key evidence: bestPair for doing well, examplePair for another issue;
  include executor / judge, W/T/L, net win, p-value and token overhead.
  For completion regression give its retained count. For insufficient evidence
  include its reason; do not manufacture a conclusive example.
- Conclusive: conclusive retained results / total retained results.
- Pass T/B, Tokens T/B and Time T/B: both arms' descriptive window averages.
  Tokens are input + output, never add cache counts. Time is seconds. These
  diagnostics are not controlled trends or measured billing cost.
- Change vs prior week: matched status changes with executor / judge; say
  "none recorded" when absent, not an invented improvement.
- Next step: the supplied nextStep. Keep unproven and insufficient skills
  visible without describing them as poor performers.

Put each plugin's skill count and category counts in its summary. Use compact
cells and full status names. Define T/B and W/T/L once before the tables.

### Resource use: tokens and time

Inside its own details region, explain treatment vs baseline resource use and
that tokens are not AI Credits or cost. Headline tokens are input plus output;
cache telemetry is separate. Give compact highest/lowest overhead lists from
`current.signals.highestTokenOverhead` and `lowestTokenOverhead`, with executor,
judge, dashboard status, sample counts and token/time overhead. Only use
available assessment.cost evidence; show unavailable, not zero. Keep matched
resource comparisons within the same skill/executor/judge and state revision
limits. Do not add repeated full per-skill resource tables.

### Methodology and evidence limits

Inside its own details region, state:

- reporting window and grouping dimensions
- official data sources
- the exact metric definitions
- current retention or history limits
- unavailable fields, especially AI Credits
- whether prior-report comments were available

Link workflow runs only from `workflowRuns.references`.
Link only to `github.com` URLs, and use no raw HTML other than `<details>` and
`<summary>`. The publisher normalizes encoded text, neutralizes unresolved
entities, and removes other links, HTML tags, and HTML comments,
and shows `<` in other HTML-like text as `&lt;`, including inside code spans.
Do not include dollar amounts, emoji severity markers, attribution footers,
user mentions, or issue-closing phrases.
