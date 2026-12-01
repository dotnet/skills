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
            echo "::error::Weekly evaluation report was not published or deduplicated."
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
      description: "Find or create the durable evaluation health issue and publish one weekly comment"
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
        - name: Load pinned publication normalizer
          uses: github/gh-aw-actions/setup@53d0749e19424a918acd82b4d140264ce48f2f14
        - name: Publish weekly evaluation report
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
                "### For week ",
                "### This week at a glance",
                "### High-level stats",
                "### Progress on matched pairs",
                "### Evaluation run health",
                "### Most and least differentiated skills versus baseline",
                "### Cost of skills: tokens and time",
                "### Executive insights",
                "### Recommendations",
                "### Trends",
                "### Plugin and skill details",
                "### Methodology and evidence limits",
              ];
              if (
                typeof weekKey !== "string" ||
                !/^\d{4}-W\d{2}$/.test(weekKey) ||
                weekKey !== expectedWeekKey ||
                typeof body !== "string" ||
                body.length < 500 ||
                body.length > 65000 ||
                /<!--\s*weekly-eval-insights:/i.test(body) ||
                !requiredHeadings.every(heading => body.includes(heading))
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
                !requiredHeadings.every(heading => sanitized.includes(heading))
              ) {
                core.setFailed("Weekly report failed validation after sanitization");
                return;
              }

              const [owner, repo] = process.env.EXPECTED_REPOSITORY.split("/");
              const issueTitle = "Weekly Evaluation Health";
              const issueMarker = "<!-- weekly-eval-insights-dashboard:v1 -->";
              const weekMarker = `<!-- weekly-eval-insights:${weekKey} -->`;
              const escapedBody = sanitized.replace(
                /(^|[^A-Za-z0-9])@(?=[A-Za-z0-9])/g,
                "$1&#64;"
              );
              const commentBody = `${escapedBody}\n\n${weekMarker}`;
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
              const alreadyPublished = comments.some(
                comment =>
                  comment.user?.login === "github-actions[bot]" &&
                  weekMarkerPattern.test(comment.body || "")
              );
              if (alreadyPublished) {
                core.info(`A report for ${weekKey} already exists`);
                return;
              }

              await github.rest.issues.createComment({
                owner,
                repo,
                issue_number: issue.number,
                body: commentBody,
              });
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
      git fetch --no-tags --depth=1 origin dashboard-eval-data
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

## Metric rules

- Use the metric contract in the evidence file. Do not replace it with an
  intuitive or approximate definition.
- Use `byModelPair[].assessment.status` for skill-value labels, exactly as
  supplied by the dashboard: `worth`, `tradeoff`, `preference-only`, `unproven`,
  `regression`, `insufficient`, and `activation-contract-failed`. Do not invent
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

Use `###` headings only for main sections.

### For week `<current.start>` to `<current.end>`

### This week at a glance

Answer three questions in three compact tables. Every row must cite its
evidence from the named fields. Do not add, remove, or reorder rows, and do
not invent links. Write "none this week" for an empty list. When the list total
is larger than the rows shown, state "N of M shown".

1. **Skills doing well**: `current.skillFocus.doingWell`, in order (total
   `doingWellTotal`). Columns: skill (plugin/skill), favorable pairs as
   `favorablePairs` of `pairCount`, best pair (executor / judge from
   `bestPair`), best pair status, and evidence: wins/ties/losses, net win as a
   signed percentage, p-value, and token overhead as a signed percentage.
2. **Skills that need attention**: `current.skillFocus.needsAttention`, in
   order (total `needsAttentionTotal`, counts in `needsAttentionByIssue`).
   Columns: skill, issue, evidence, and next step (`nextStep`, verbatim). For
   evidence, use `completionRegressionResults` for `completion-regression`;
   otherwise use `affectedPairs` of `pairCount` plus the `examplePair` executor,
   judge, wins/ties/losses, and net win. Add `insufficientReason` for
   `insufficient`.
3. **Infrastructure issues that need an update**:
   `infrastructureIssues.items`, in order (total `infrastructureIssues.total`).
   Columns: issue (`category`), kind, evidence (verbatim), effect (`impact`),
   and tracking. For tracking, link `tracking.url` with its `scope` ("fix" or
   "partial fix"). When `state` is `resolved`, write "resolved by" before the
   link and do not recommend action. When `state` is `recurred-after-fix`,
   write "recurred after" before the link and recommend reopening it. When
   `tracking` is null, write "not tracked" and add a
   recommendation to file an issue.

### High-level stats

Give two separate tables. They answer different questions and use different
denominators, so do not merge them or chart them together.

1. **Skill value**: from `current.valueSummary` and `previous.valueSummary`.
   Show the status counts for all seven dashboard statuses, `decidedPairs`,
   `favorablePairs`, and `favorableRateOfDecided` as a percentage. Explain in
   one sentence that the denominator is decided model pairs (worth, tradeoff,
   preference-only, unproven, and regression). Insufficient and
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

Then give a short context table, current and prior side by side: official
workflow run count and conclusions, executor and judge models, average
workflow duration, treatment and baseline pass rates with pass-rate lift as
diagnostics only, expected coverage status, and AI Credits status. State that
workflow-run statistics cover the scheduled official population, and retained
skill statistics can also include published main-branch manual evaluations.

Below the tables, include this GitHub-renderable fenced `mermaid`
`xychart-beta` chart, in percent with one decimal place: conclusive rate
(`measurementHealth.conclusiveRate`) for the previous and current window. Do
not chart raw result counts, because counts grow when models are added.

Use only exact values from the evidence file. Omit a chart and state the gap
when its values are missing. Name the windows and units. Use no links, click
actions, HTML, external images, or Mermaid configuration directives. Do not use
charts to imply causation across revisions or equate tokens to cost.

### Progress on matched pairs

Use `comparison.statusTransitions`. This is the improvement signal: the same
plugin, skill, executor, and judge in both windows. Give:

- one sentence with `matchedPairs`, `revisionChangedPairs`, and
  `revisionUnknownPairs`. State that a status change on a pair with a changed
  revision can come from a skill, scenario, grader, or harness change, so it
  is a trend, not proof that one cause improved the skill
- a GitHub-renderable fenced `mermaid` `xychart-beta` bar chart of the
  `categories` counts other than `unchanged`, with one bar per category
- a table of `changes`, in order: skill, executor, judge, previous and current
  status, category, previous and current net win as signed percentages, and
  revision changed. When `changesTotal` is larger, state "N of M shown"

Gained-benefit and resolved-regression changes are progress. New-regression
and lost-benefit changes need review.

### Evaluation run health

Start with this explanation: "All scheduled workflows can be marked failed,
because a workflow is marked failed when any one job fails. Each job evaluates
a separate group of skills. Results from jobs that completed are still
published and are the evidence in this report. A failed job reduces coverage;
it does not change the retained results." Use the actual run count and
conclusions. Then give:

- a table of every run in `workflowRuns.references`: date, conclusion, short
  revision (first 7 characters of `headSha`), failed job count, and the cause
  categories from `failedJobCauses`, with a link to the run
- a table of `workflowRuns.failureCauses`: category, description, failed job
  count, affected run count, effect (`impact`), and tracking link from
  `tracking`, sorted as given

Name the cause that affects every failed run, if one exists. If
`failedJobsAvailable` is false, state that failure causes were unavailable.
Do not invent causes from job names.

### Insufficient evidence by reason

Give a table from `current.measurementHealth.insufficientPairsByReason`:
reason, pair count, meaning, and action. Use these meanings and actions:

- `too-few-trials`: the comparison was underpowered. Action: add stimuli or
  trials to the eval.
- `measurement-incomplete`: activation or preference evidence was missing.
  Action: investigate missing results in the evaluation harness.
- `activation-unverified`: activation was not evaluated for the pair.
  Action: check that the eval records skill activation.
- `no-preference-evidence`: no preference comparison was recorded. Action:
  check the eval graders.

Also give the count of `activation-contract-failed` pairs. Action: review the
skill description or the eval activation expectation.

### Most and least differentiated skills versus baseline

Explain that baseline is the same task run without the skill. Use the latest
dashboard evidence per skill/executor/judge pair, not a pooled skill verdict.
Give compact tables with skill (plugin/skill), executor, judge, dashboard status,
preference net win (`assessment.evidence.netWin`), and token and time overhead (`tokenOverheadRatio`,
`durationOverheadRatio`) as signed percentages:

- **Most differentiated**: `current.signals.mostDifferentiated`, in order.
- **Least differentiated**: `current.signals.leastDifferentiated`, in order.
- **Treatment below baseline**: every entry in
  `current.signals.treatmentBelowBaseline`. These have the dashboard's
  `regression` status, not merely a negative completion pass-rate delta.

List `current.signals.insufficientEvidence` as insufficient evidence, and
`current.signals.activationContractFailures` separately. Preserve the executor
and judge for each entry. Neither category belongs in the least-differentiated
ranking. Native completion regressions remain separate operational warnings.

### Cost of skills: tokens and time

Explain in one sentence that this section compares the resources a task uses
with the skill (treatment) and without it (baseline). Use the dashboard's status
to describe the quality/resource tradeoff, never completion pass-rate lift.
Headline tokens are input plus output; cache reads and writes are separate
diagnostics and must not be added to headline tokens. Then give:

- a compact table from up to five `comparison.matched` pairs: latest treatment
  and baseline tokens and time per trial for each window, token and time
  overhead, and activation rate. Name each skill, executor, and judge. Use the
  assessment's cost availability gate; show unavailable rather than a zero
- a GitHub-renderable fenced `mermaid` `xychart-beta` bar chart of token
  overhead and time overhead in percent for one matched pair across both
  windows, naming its skill, executor, and judge, with savings as negative
  values. Omit it if either assessment has no cost evidence
- **Highest token overhead**: `current.signals.highestTokenOverhead`, in order
- **Lowest token overhead**: `current.signals.lowestTokenOverhead`, in order

Each ranking table has skill, executor, judge, dashboard status, baseline and
treatment sample counts, treatment and baseline tokens, token overhead,
treatment and baseline seconds, and time overhead. Do not replace a dashboard
status with a conclusion based only on cost or completion pass rate. Report tokens, not cost; never
convert tokens to AI Credits or dollars.

### Executive insights

Provide 3-5 short findings for an executive audience. Lead with impact, then
cite the exact metric or count.

### Recommendations

Use a compact table with priority, action, affected plugin or skill, and
supporting evidence. Provide about five simple, actionable recommendations.
Do not repeat rows from "This week at a glance"; add only actions that are not
already a next step or a tracked infrastructure fix. Name the
plugin or skill when the evidence supports that specificity. Do not recommend
changing a skill when the evidence instead indicates harness failure,
underpowered evaluation design, or missing telemetry.

### Trends

Provide:

- 3-5 recurring trends that match prior weekly reports or the previous window
- new trends to watch this week

State when there is not enough historical evidence to establish a trend.

### Plugin and skill details

Group by plugin. For every skill with evidence in the current window, include:

- dashboard status counts across its model pairs, not one pooled value verdict
- retained published result count
- treatment pass rate, differentiation rate, average treatment duration, token
  use, and published-result reliability as window diagnostics only
- operational warnings such as flaky, nonconclusive,
  model-sensitive, consistently passing, underpowered, timeout, activation
  failure, native completion regression, or preference loss, separate from the
  dashboard status

Use compact tables. Put large plugin sections in `<details>` blocks, with blank
lines around the summary and table so GitHub renders the Markdown. Use full
status names, not unexplained abbreviations. Keep every skill's evidence.

### Methodology and evidence limits

State:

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
