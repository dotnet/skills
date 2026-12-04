# Investigating Evaluation Results (Vally)

This guide is for AI agents (and humans) investigating non-passing, invalid, or warning-bearing skill and custom-agent evaluation results. Skills are produced by the **Vally** harness via `eng/vally-adapter/adapt.mjs`; custom agents use the native Copilot SDK lane and `eng/vally-adapter/adapt-agent-results.mjs` because Vally cannot register custom agents. Both lanes emit the same result schema.

For the end-to-end architecture, decision policy, metric definitions, and
historical examples, start with the
[Skill evaluation infrastructure overview](./README.md).

Workflow packages under `agentic-workflows/` use the native SDK adapter too.
Their specs live at `tests/agentic-workflows/<package>/eval.yaml`; result identity
is the package name with `skillKind: workflow` and
`evaluationLane: workflow-prompt-sdk`. The baseline omits workflow guidance,
the isolated arm uses the real imported workflow prompt and installed resources,
and the package arm adds registered bundled agents. These are offline
fixture-based decision/proposal evaluations, not live Actions jobs or published
safe outputs. Compile/helper checks and consumer runtime evidence are separate.
Missing context/import/resource errors invalidate the measurement; no-op
scenarios still require primary `workflow.<package>` activation.
The native runner enforces shell denial for all offline workflow model arms;
this is not merely an instruction in the prompt. Published dashboard JSON keeps
`skillKind: workflow`, its offline execution lane, exact persona activation, and
package-manifest/eval source links.

Every target runs in up to three variants — **baseline** (no target), **isolated** (only the target plus declared dependencies), and **plugin** (the production plugin surface). Skill evals run through Vally (`@microsoft/vally-cli`). Agent evals run through `skill-validator evaluate`, which registers `CustomAgents` directly and retains target activation, nested delegation, invoked skills, tool calls, completion, tokens, and wall time. Both adapters write one `results.json` per expected target, including an explicit invalid result when required evidence is missing.

PR target discovery treats a root `plugin.json` edit as a full-plugin behavior
change only when fields other than `version` differ. The automated version sync
stamps generated versions into the root, Claude, and Codex manifests without
changing the registered production surface, so version-only sync PRs do not run
unrelated skill or agent evaluations. Both manifests must be strict JSON objects
with one valid `major.minor.patch` string in the top-level `version` property.
New or semantically changed root manifests select every skill and agent eval for
that plugin. A fully deleted plugin has no surviving target to evaluate. If the
plugin directory survives but its root manifest is missing or invalid, target
discovery fails explicitly because it cannot safely enumerate the production
agent surface.

Evaluation-infrastructure changes run one fixed Vally sentinel from each
representative plugin: `dotnet/csharp-refactoring`,
`dotnet-msbuild/build-perf-diagnostics`, and
`dotnet-test/writing-mstest-tests`, the native-agent sentinel
`dotnet-msbuild/agent.build-perf`, and the agentic-workflow sentinel
`agentic-workflows/build-failure-analysis`. This exercises the Vally baseline,
isolated, plugin, comparison, and adaptation path, the native custom-agent
adapter, and the workflow-prompt SDK lane without making infrastructure
validation depend on every unrelated eval in those plugins. Discovery fails if
any sentinel is unavailable. Valid version-only root manifest changes do not
run model evaluations; repository versioning and manifest checks validate
those mechanical edits. Skill, agent, test, and semantic manifest changes
still select their normal targeted plugin evaluation surface.

The native agent parser stages `stimuli[].environment.files`, not a shared
suite-level `environment.files` block. Declare required authentication helpers
and other shared inputs in every stimulus that uses them. A missing
`.eval/authenticated_artifacts.py` in a command grader is a spec-staging defect,
not evidence of an agent content or preservation failure.

Native executor sessions now supply the exact project workspace and staged
reference-only catalog files. Consumers read those resources, not hidden
skill-tool names, and normal shell hooks defer to typed SDK permissions rather
than manufacturing an unsupported custom approval prompt. Explicit shell
denial remains enforced. Baseline identity includes this execution contract:
do not reuse recordings from the older workspace/permission behavior.

Native agent stimuli may opt in with the quoted string tag
`tags.deny_shell: "true"`. Unlike the post-run `tool-calls` grader, this rejects
actual shell execution in all arms
without changing file-tool permissions or the existing sandbox. Setup and
post-run command graders still execute under evaluator control. A
`ShellDenied` assertion requires an evaluator-recorded `evaluator.shell_denied`
event; an agent's claim of denial is not evidence. Check this assertion alongside
the generated-file and truthful-partial-output graders. The saved event includes
the requesting session ID, including nested-agent callbacks. Omitted or false
policies preserve existing behavior, and a denied-shell run cannot reuse a
normal-permission baseline. See the shipping validator's
[permission policy reference](../skill-validator/src/docs/InvestigatingResults.md)
for the contract. This extension is not supported by the Vally skill lane.
The trusted validator is built from `github.workflow_sha`, not the PR checkout;
land the harness support at that trusted ref before enabling the scenario in CI.
Older validators may ignore the unknown option, so a result missing the
`ShellDenied` assertion and its trusted rejection event cannot prove denial.

Native generator evals also check `constraints.reject_agents` against actual
delegate-start events and `constraints.reject_shell_retries` against shell
requests after trusted denial. Primary selection is not self-delegation.
Both inline and deferred execution now persist enriched deterministic metrics
before judging, so saved-run completion and denial evidence survive rejudge.
An older recording with empty assertion results is not objective completion
evidence merely because its rejection events survived.

> Note: the linter (`skill-validator check`) is a **separate** workflow (`skill-check.yml`) and is unrelated to these eval results.

## Local runs

`eng/run-skill-evals.sh` delegates to `eng/evaluation-tools/run-skill-evals.mjs`
and requires `npm ci --prefix eng/evaluation-tools`. It uses CI's pinned Vally
entry point and SDK startup guard, generates all three skill arms per plugin,
and runs the shared retry and comparison adapters with five workers by default.
Under `eval-results/_experiment/local-<id>/<plugin>/`, inspect
`expected-evals.json`, `experiment.yaml`, `runs/`, `executor-retry-summary.json`,
`adapter-summary.json`, and any `previous-results/` archive. The saved experiment
is an audit copy; to replay it,
place it beside the base experiment at the repository root so its relative
paths resolve correctly.

Local success requires exact expected/observed/written result accounting and
zero measurement-invalid evals. Underpowered evals and measured quality outcomes
remain informational. Vally exits 1 for any execution, grader, or cleanup error.
The local runner retains any nonzero experiment exit, even if retries recover
executor errors, because a cleanup error can occur in the same run without a
result record. Plugin-arm errors are never retried. A retry helper failure is
also retained even if adaptation renders usable
partial evidence; results on disk alone do not prove the invocation succeeded.
A step timeout skips adaptation and keeps only the raw `runs/` output.
CI only warns on a nonzero experiment exit and relies on result accounting.
The comparison timeout scales with the selected eval count, up to 596 hours. Prior selected
verdicts are archived before removal from the live results tree, so failed
runs cannot leave them looking current. Only the selected verdicts count, and unrelated prior
results are preserved. No token pool, hosted SDK/feed setup, or overfitting
judge is provisioned locally. The plugin arm still loads skills only, not the
plugin manifest's custom agents or MCP servers.

## Using this guide with an AI agent

When an evaluation has a non-pass or warning, the PR comment includes a ready-to-use prompt. Copy it to your AI agent. The agent downloads the artifacts, reads this guide, analyzes the `results.json` files, and suggests fixes.

## Quick start

Trusted discovery scripts and evaluated content can come from different
revisions. An infrastructure PR predating workflow eval support can contain
`agentic-workflows/<package>/aw.yml` but no corresponding
`tests/agentic-workflows/<package>/eval.yaml`. Newer trusted discovery then fails
closed with `Workflow package '<package>' has no eval.yaml` before evaluation.
Integrate the already-landed workflow evaluation prerequisites into the PR
content snapshot; do not hide the failure by skipping missing specifications.
Validate discovery against the exact updated head. A local discovery pass is
not a paid evaluation result or trusted/default harness certification.

The default PR evaluation profile uses `claude-sonnet-5` and `gpt-5.6-luna`.
Sonnet is judged by `gpt-6.1-terra`; Luna is judged by `claude-haiku-4.5`.
The `full` profile includes those defaults. Explicit profile selections still
apply, and scheduled runs use their configured profile.
Read the model and judge fields in each result, rather than assuming that an
older run used the current defaults. The separate health and issue-triage
workflows default to `gpt-5.6-sol`; they do not choose the PR evaluation models.

### Judge-only CI replay

Dispatch `evaluation` with `rejudge_run_ids` set to one or more comma-separated
completed evaluation run IDs. Set `rejudge_artifact` to one exact
`vally-results-*` artifact name as a filter for a small pilot; leave it blank
to rejudge every matching artifact from those runs. By default, all mode selects
artifacts whose executor model suffix starts with `gpt-`; change
`rejudge_executor_prefix` for another model family, or clear it to include
all models. `rejudge_original` and
`rejudge_candidate` name the two judges that the current toolchain runs over
the same saved executor evidence (Haiku 4.5 and Haiku 5.5 by default). One
credential must pass availability probes for both judges. Do not combine this
mode with a PR number or dashboard
publication. A retried source run can contain **several artifacts with the same
name**: the name filter selects all their distinct IDs, not one arbitrary
artifact. Each replay leg downloads exactly its selected ID, verifies the
run/name metadata and archive digest when supplied, and reports that ID.

This path never starts executors. It reuses the saved baseline and skilled
trajectories or two copies of a native agent session database. The authoritative
comparison is between two fresh results generated by the same current adapter,
prompts, pinned Vally packages, validator, credential, and workflow SHA.
Recorded source judgments remain only as non-authoritative historical context.
Separate `judge-replay-*` artifacts hold both current result sets, paired
per-trial evidence, historical context, source run/artifact/SHA provenance,
current-toolchain provenance, and total replay wall time. The report fails for
missing artifacts, trials, invalid judgments, activation drift, unsupported
recovery, changed executor evidence, or ambiguous pairing. Saved pass-check
alignment is only a diagnostic, not
accuracy ground truth. Ties and direct preference reversals are counted
separately. The whole-plugin arm is not part of this primary
baseline-versus-skilled comparison. Source artifacts must still be unexpired.

#### Replay provenance and slot identity

New source artifacts contain `source-commit.json`, written by the original
evaluation job from the **evaluated content checkout**. Its `source_sha` is the
commit to report. Do not use the source workflow run's `head_sha` as a
substitute: PR-targeted runs can carry the default-branch workflow SHA there.
Older artifacts without the manifest require independent proof before
rejudging: a completed PR-targeted run, a uniquely identified artifact ID and
upload log (across all attempts; duplicate job IDs count only when their logs
are identical), the artifact creation time within that
job's successful upload step, and the **same job's raw log** showing the
content-checkout ref and matching HEAD plus the exact uploaded name and
artifact ID. The later checkout of trusted evaluation tools is **not** the
evaluated content. Replay reads raw timestamped job logs with
`gh api --allow-escape-sequences` and bounds each action by its job-API step
time and action marker; `gh run view --log` may label every line
`UNKNOWN STEP`. The bound SHA must also resolve through the commit API and
have an `evaluation-status` commit status linking back to that run. A dispatch
title supplies its requested SHA; other PR triggers require one unambiguous
gate-log binding. Missing, conflicting, or ambiguous evidence stops replay.

Vally replay uses the **original** result's `evalFile` and every saved
`scenarios[].expectActivation` boolean as its complete activation contract;
it does not reread `expect_activation` from the replay checkout's `eval.yaml`.
Missing or duplicate scenario expectations, missing eval provenance, or
candidate scenario coverage drift fails closed. Normal evaluation still reads
the checked-out eval spec. Future Vally `scenarios[].trials[]` preserve
`trialIndex`. For old single-trial scenarios without it, replay accepts a slot
only when preserved baseline and skilled executor shard keys each identify the
same unique trial index. Old multi-trial arrays without explicit indices cannot
be paired by array position and are not replayable. Comparison requires the
**exact same** `(skill, scenario, trialIndex)` keys on both sides; a scenario
with no trial supplies no comparison key but retains its activation contract.
The verdict's `trialCount` counts preference-eligible stimulus votes, **not**
all raw trial rows: dormant scenarios may still have judged trial evidence.
Native artifacts with recovered agent-timeout scenarios are not eligible for
judge-only replay. Their authoritative result can contain a replacement
scenario whose sessions remain in the separate `_agent-timeout-retry` audit
tree rather than the original `sessions.db`. Replay fails closed when
`agent-timeout-retry-summary.json` reports a recovery, or when that retry audit
tree exists without its summary. Native replay rejects non-agent session
roles and scenarios with multiple saved run indices: either can cause the
judges to compare different executor outputs under the same trial key. Native
replay also deletes any copied
`results.json` before invoking rejudge, so a same-model control requires fresh
validator output.

### SDK startup failures

`Cannot set session filesystem provider while sessions are active` can indicate
an SDK startup race, not a skill or judge failure. In SDK 1.0.11, 1.0.13, and 1.0.14, concurrent
startup calls can create multiple transports. Supported versions through SDK 1.0.26 require
session creation to wait until the filesystem provider is ready. The trusted
`eng/evaluation-tools/vally.mjs` launcher loads a version-checked startup guard.
For those older supported versions, it shares startup per client and waits for
readiness before creating or resuming sessions. SDK 1.0.29 fixes both races, so
the startup guard leaves its native startup implementation unchanged and session
wrappers only enforce the independent unsupported-provider policy. Unknown
versions still fail explicitly until their startup behavior has been reassessed.
The guard does not reduce trial concurrency or suppress startup failures.
Both evaluation and comparison commands use this launcher through `PATH`.
When updating the SDK, reassess the guard and run
`node --test eng/evaluation-tools/*.test.mjs` before changing the supported
versions or removing it. On SDK 1.0.29, these tests exercise native startup and
session ordering and verify that the guard leaves the methods unchanged.

### Native session persistence and historical workspace filesystem failures

The current pinned toolchain is Vally/CLI 0.21.0 with Copilot SDK 1.0.29.
Vally no longer supplies `LocalSessionFsHandler` or a session-fs provider factory.
It uses native SDK persistence, then exports session history to the requested
log root before disconnecting. The launcher must not import Vally 0.14's deleted
internal handler or install a provider rooted at the export destination.

The old workspace proxy and its staged module have been retired. The launcher
version-checks the reviewed Vally contract and rejects any explicitly supplied
`createSessionFsProvider` before startup, factory execution or session creation,
including on resume and without a working directory. Reintroducing that route
requires reassessing its workspace isolation contract, not widening a version
allowlist. The shared SDK startup/readiness guard remains in place.

`node --test eng/evaluation-tools/*.test.mjs` exercises the installed Vally
executor's logged-session configuration through real SDK create/resume methods
with a stub transport, checks provider rejection and runs the merged-tree
`vally.mjs --version` launcher. These are credential-free compatibility checks,
not model runs or a certification of native filesystem isolation. Native SDK
persistence is upstream behavior; this change adds no host filesystem overlay
and does not sandbox runtime, shell, log-export or custom tool I/O.

The following describes historical Vally 0.14 evidence, not the current provider
contract.

With Vally 0.14 and Copilot runtime 1.0.80, native `view` can report
`Path does not exist` for a file that a shell reader opens at the exact same
absolute path. This is not necessarily a missing fixture/reference. Instrumented
provider calls reproduce the cause: native `view` calls the session-fs provider's
`stat` with the workspace path, but Vally's `LocalSessionFsHandler` confines paths
to the separate session-log root and rejects the request as a root escape.

The same mismatch affects native `apply_patch` writes. A read-only repair makes
`view` work but leaves editing broken: SDK events can show repeated
`Session filesystem path escapes root` failures before the model falls back to
shell edits. Inspect `tool.execution_complete.data.error`, not just the shorter
normalized tool result. This can affect one executor family more than another
and inflate its turns/cost even when the final answer and comparison complete.

The historical launcher installed a Vally-version-checked fail-closed guard for that local
provider during both session creation and resumption. Absolute workspace requests
outside the provider's existing log root
are rejected with `ERR_EVALUATION_WORKSPACE_ISOLATION_REQUIRED` and an actionable
message, without canonicalizing or opening workspace paths. Both endpoints of
rename are checked, including mixed relative/absolute requests. Relative session
paths and absolute log-root paths (including a log root nested in the workspace)
retain the original provider's behavior. Paths outside the workspace likewise
go to the original provider; other provider implementations are not wrapped.
This guard does not make the original log provider a security sandbox.

**Historical integration effect:** native workspace reads and patches remained unavailable.
Provider-level `exists` rejects, but SDK 1.0.11's adapter catches all `exists`
errors and returns `{ exists: false }` without an error field. That upstream
protocol limitation is not corrected here. Read/stat/mutation failures retain
the actionable message with SDK error code `UNKNOWN`; inspect tool events rather
than relying on existence probes alone. Shell fallback may still complete a task, but that is not evidence
of repaired native functionality or successful harness/default certification.
Historical tests covered explicit rejection, intermediate-parent swaps, unchanged session-log
operations, and the SDK's synchronous factory/session/configuration contract:

```bash
node --test eng/evaluation-tools/*.test.mjs
```

The previous host-filesystem workspace overlay has been removed. Its separate
canonicalization and pathname-based operation permitted an intermediate-parent
symlink swap to redirect reads and mutations outside the workspace. Rejecting
workspace extensions eliminates that overlay's check/reopen window; it does not
claim atomic confinement of the existing log provider or shell tools. Vally
0.14's executor uses `approveAll`; tool permissions do not establish an
independent adversarial boundary for this host-side provider.

The existing Node filesystem APIs and SDK provider interface do not supply
descriptor-relative traversal for the full read/create/mkdir/rename/remove
contract. `O_NOFOLLOW` on a final file open does not protect intermediate
parents. Rechecking paths or serializing provider calls cannot prevent another
process from swapping them. If adversarial confinement is required, an
upstream integration is needed before restoring native workspace I/O: use a
provider with platform-native atomic traversal, or enforce and verify an
equivalent OS isolation boundary around the Node provider and every workspace
writer. A sandbox around only the CLI is not evidence that provider I/O is
isolated. There is no trust flag, opt-in path, or environment override that
re-enables the unsafe overlay. A verified alternative must be implemented and
validated with swap-race coverage before such a provider can be reintroduced.

Reassess this compatibility layer on a Vally/SDK upgrade. A local launcher fix
does not retroactively repair earlier trajectories, and CI uses its trusted
harness revision; verify that revision before attributing the fix to an official
run. Read actual `session.start.data.copilotVersion`, not just the installed
package manifest or a shell CLI's version, when comparing runtime provenance.

The trusted CI install stages `vally.mjs` and `sdk-startup.mjs` together. It runs the staged launcher with
`--version` before token selection; a missing module fails installation rather
than starting paid trials. Staging tests execute the workflow's copy commands
and verify local import closure. This deployment check does not certify native
workspace I/O, confinement or a default-branch revision.

### Investigation steps

1. **Download the results artifacts:** `gh run download <run-id> --repo dotnet/skills --pattern "vally-results-*" --dir ./eval-results`
2. **Skim the run's step summary** (the "Full Results" link) for the complete metrics and scenario tables.
3. **Read `adapter-summary.json` and each `results.json`** (`eval-results/vally-results-*/<plugin>/<skill>/results.json`). The summary proves expected-versus-produced accounting; each skill file gives the compare state and evidence.
4. **Identify the result pattern** using the categories below and fix in priority order: invalid accounting or judge evidence → timeouts → activation contract → underpowered design → quality/preference.
5. **Apply the fix**, push it, and evaluate that exact commit only when authorized. Submit a PR review containing `/evaluate` (recommended), or comment `/evaluate <new-head-sha>` in the PR conversation.

### Job success is not a passing measurement

Check retained results even when `evaluation-status` or a triage comment says
"Evaluation passed". Run 38908547657 completed successfully, but its schema-5
artifacts reported six `VALID_REGRESSION` results with
`stateReason.code: native_completion_regression` and four underpowered
`INVALID_INCONCLUSIVE` results. Successful execution and complete artifact
accounting do not override those verdicts. Preserve them while investigating;
do not infer quality approval from the workflow conclusion.

For native workflow results, inspect `_agent-evaluation/**/verdict.json`,
including each role's `metrics.assertionResults`, `taskCompleted`, and
`agentOutput`. Replay saved proposals against the original fixture and exact
deterministic grader arguments before changing workflow guidance. In that run,
a correct stale-revision no-op failed a hidden lexical requirement for
`changed|stale|moved|differ`, and an explicit denial of an "all tests passed"
claim failed a forbidden-phrase check. Those are grader-contract problems,
not evidence that the JSON action enum is wrong. Other losses were real:
commenting on a stale head, inventing an MSBuild portability problem, or
choosing `comment` where an advisory `review` was required. A missing explicit
zero-execution explanation is distinct from those false negatives. Do not
erase all recorded regressions because some assertions are defective.

The corrected workflow checker accepts the reproduced revision-mismatch
equivalents (`does not match`, `does not equal`, `matches neither`, and
`no longer the current`) and empty-record descriptions without requiring the
word "qualifying". The structured no-op, empty-findings, no-visible-body,
fixture digest, citation, selection identity and publication guards remain.
Test-success checking distinguishes directly negated or explicitly denied
quoted phrases from affirmative claims, checking each prose field separately;
a denial in one field does not excuse a success claim in another. This is a
bounded phrase check, not a general natural-language entailment classifier.
Typographic quotes and inline Markdown formatting are normalized before
checking, and explicit absence-of-evidence denials are accepted. Empty-bundle
checks require aggregate record absence or an absence statement enumerating
all five collector categories, not an incidental `no failure`/`no crash`
substring. Both branches require an existence/collection predicate or an explicit
`no records to report/cite/analyze` explanation; "no records were omitted"
establishes completeness, not absence. Scoped `test`/`collector`
qualifiers do not change aggregate scope. Explicit positive-record assertions
in the reason or limitations cannot be excused by a separate absence statement.
Direct negations and explicit evidence denials apply only to the immediately
following assertion, with a bounded collector subject where applicable; a later
affirmative or a claim in another field is still rejected.
Negated collector/file subjects are scoped to their own collection assertion,
not later clauses or independent statements. A denial of a subject-level denial
does not excuse the resulting positive-record claim.
Absence statements must themselves be asserted: a local denial or an inability
to conclude absence cannot establish an empty bundle. A negated absence
contradicts the empty fixture even if another field asserts absence. Test-success
phrases account for both prefix and suffix denials, so denying an explicit
denial does not make an unsupported success claim acceptable.
Every accepted finding string is checked recursively, including additional
fields, nested arrays/objects and object keys. Denial scope never crosses
between strings, so a valid denial cannot excuse an affirmative in a sibling.
These checks use decoded, whitespace-normalized prose rather than JSON
escapes, so a newline between `No` and `qualifying` is not a failure. The actual
fixture must also be complete with an empty file inventory. The `No-op` action
label cannot bridge to an invented positive failure record later in the reason.
The checker remains hash-pinned in all four workflow specs.

These changes are prospective. Replaying the 258 retained native proposals
from run 38908547657 with the corrected checker accepts seven previously
rejected equivalent no-ops, preserves 137 prior passes, and still rejects 114
proposals. It does not rewrite the six recorded result-level regressions,
the four underpowered results, or the original assertions and judge output.
Actual stale-head, technical, action-selection and citation failures remain.
Only a separately authorized new measurement could establish new aggregate
results; do not derive a new quality pass from this offline diagnostic replay.

Separate executor lanes and trusted tooling from evaluated content. The same
run retained native workflow sessions on runtime 1.0.79 and Vally skill
sessions on 1.0.80. Original root-escape errors occurred in the Vally lane;
the current workspace guard's rejection signature was absent. Evaluation of
a PR content SHA therefore does not prove adoption of its launcher/provider
changes. A repair or offline replay does not retroactively certify these
recordings, and additional repetitions do not repair underpowered suites.

> The `--pattern "vally-results-*"` flag matters — without it, `gh` also tries to download non-zip artifacts and exits non-zero.

## The PR comment

`eng/vally-adapter/consolidate.mjs` renders the comment and the fuller step summary. The PR comment starts with:

- the number of unique targets, execution models, and model/target results;
- the exact evaluated commit and judge model;
- expected / observed / written result accounting, with missing, unexpected,
  invalid, recovered, and unresolved counts; and
- whether the objective completion regression gate is enabled. Native workflow
  results can report objective completion regressions; inspect the actual
  result state and lane rather than assuming all lanes share the same policy.

Its compact table has these columns:

| Column | Meaning |
|--------|---------|
| `Skill` | Skill under test |
| `Model` | Model used for the baseline and skilled agent runs. This prevents duplicate skill rows from being ambiguous |
| `Verdict` | ✅ Improved / a cause-specific ➖ no-clear-winner label / 📉 Preference loss (report only) / ⚠️ Invalid or underpowered / 🔻 Objective regression when that gate is enabled |
| `Gate evidence` | `n` preference-eligible distinct-stimulus votes, stimulus W/T/L, `d` discordant votes, exact one-sided `p`, net win, and the separately retained dormancy count. A pass needs `p ≤ 0.05`, net win ≥20%, and a passing dormancy activation contract |
| `Overfit` | Overfitting-judge severity — ✅ Low, 🟡 Moderate, 🔴 High, — none — with its score |
| `Warnings` | Activation gaps, timeouts, recovered judge slots, and unresolved comparison errors |
| `Next action` | A cause-specific repair step. It does not recommend more repeated runs as a power fix |

A collapsible **How to read this report** block follows the table. The PR
comment includes details only for non-passing, invalid, or warning-bearing
results. Each block says why the result did not pass, gives the next repair
action, names weak or warning scenarios, includes one clearly labeled
illustrative judge excerpt when available, and separates repeated-run
reliability from stimulus-vote gate evidence.

`--format full` (the workflow summary) keeps every result and adds `Δ Pref`,
isolated/plugin quality, and baseline quality. These are triage metrics. They
are not the gate. The `p` value applies to one model/target result; the renderer
does not apply a matrix-wide multiple-comparison correction.

### Reading the evaluation dashboard

The Skills Evaluation Dashboard preserves the same distinction. Its **Latest
Verdict Evidence** table shows the latest retained result per executor model:
the authoritative preference-eligible distinct-stimulus W/T/L vote, discordant
count, exact one-sided sign-test p-value, and net win. It shows how many
dormancy stimuli were retained but excluded from preference inference. The
table also separates expected dormancy (`tags.expect_activation: "false"`) and
non-model-invocable reference skills from missing or unexpected activation,
and exposes compact paired-judge excerpts plus source links when the result
contains them.
Plugin-arm activation is target-specific. The adapter reads named skill events
and ignores sibling-skill invocations when computing the target's activation
and post-activation telemetry.

Each evidence header also shows the evaluated commit and compares it with the
commit that supplied the deployed dashboard UI. A yellow warning means the
commits differ. When their timestamps establish that the evidence is older, the
warning displays the age and identifies it as retained historical evidence; if
age is unavailable or the evidence is not older, it reports only the mismatch
and asks the reader to verify the revision. A green notice means the commits
match. If deployment metadata is unavailable, the dashboard reports the
comparison as unknown rather than guessing.

If the replay viewer's source is unavailable, the deployment checks the
existing viewer and staged evaluation data before publishing without replacing
the viewer. The job summary records the retained viewer revision and the job
emits a warning after deployment to keep the source outage visible without
failing the run. A missing viewer or
evaluation data stops deployment. Session-data publication is separate and can
still fail.

Retained Skill Value entries also carry a stable evaluation execution identity
so repeated judge views do not multiply executor resource telemetry. Native
target non-activation is preserved separately from the dormancy activation
contract and cannot qualify as proven differentiation. Native objective
completion regression is also retained separately and overrides favorable
preference evidence. Weekly health reporting labels its ratio as
**published-result reliability** because failed executions can produce no
retained target output; complete expected-target coverage is reported as
unavailable rather than inferred from retained rows.

The 0–10 **Quality Score Triage** summary and trend charts remain useful for
spotting changes in absolute grader scores. They do not decide pass/fail. Older
dashboard history predates the additive `verdictEvidence` payload, so the UI
labels authoritative evidence unavailable for those runs instead of deriving a
verdict from score averages.

## Understanding `results.json`

Each file has a top-level object:

| Field | Description |
|-------|-------------|
| `schemaVersion` | Adapter schema version. Version 2 adds explicit states; version 3 makes stimulus votes authoritative and separates repeated-run evidence; version 4 separates dormancy activation contracts from preference-eligible evidence; version 5 identifies the target with `skillKind` and adds native-agent activation/delegation evidence |
| `skillKind` | `skill` or `agent`; custom-agent results are never represented as invocable skills |
| `evalFile` / `expectedEval` | Normalized eval path and whether it was in the pre-run manifest |
| `model` | Model used for agent runs |
| `judgeModel` | Model used by `vally compare` |
| `timestamp` | When results were written (UTC) |
| `verdicts[]` | Per-target results (one entry, since each adapter writes one file per skill or agent) |

### Verdict structure

A verdict carries **both** the head-to-head preference and absolute per-role data. `state` is authoritative. Boolean fields remain for compatibility with older consumers.

| Field | Description |
|-------|-------------|
| `skillName` / `skillPath` | Compatibility field names containing the evaluated target name and source path; `skillKind` disambiguates skills and agents |
| `evalFile` | Normalized eval path, duplicated from the top level so it survives merges that concatenate `verdicts[]` from many files (the dashboard publish step does this; its merged file keeps only the first file's top-level `evalFile`) |
| `state` | One of `VALID_PASS`, `VALID_REGRESSION`, `VALID_NO_CHANGE`, or `INVALID_INCONCLUSIVE` |
| `stateReason` | Machine-readable `{ code, phase }`. Use this field for automation; do not parse `reason` |
| `noChangeDiagnosis` | Canonical subtype for a `VALID_NO_CHANGE` preference result: `all_ties`, `mixed`, directional `*_tie_limited` / `*_unproven`, or `*_sparse`; renderers consume this key so PR and dashboard labels stay aligned |
| `passed` | **The gate.** `true` only when `conclusive`, at least 5 preference-eligible distinct stimuli were counted, `signTest.pValue <= 0.05`, `netWin >= 0.20`, and `activationContract.passed == true` |
| `netWin` | `(wins − losses) / preference-eligible stimulus votes` — the effect size the gate reads. Magnitude-free, so an identical eligible W/T/L record always yields an identical preference verdict |
| `practicalSignificance` | `{ netWin, minimum, passed }`. The absolute directional effect must reach 20%; this blocks sparse records such as `5W/95T/0L` |
| `signTest` | `{ wins, ties, losses, discordant, direction, pValue, alpha }` — exact one-sided binomial tail over discordant stimulus votes. **This is what decides.** Ties cannot support a win, so they hold `discordant` down |
| `regressed` / `preferenceRegressed` | `regressed: true` is reserved for an objective native-agent completion regression (`VALID_REGRESSION`). Native adaptation clears the generic comparison layer's reverse-preference compatibility flag unless objective completion regression wins. `preferenceRegressed: true` records the credible LLM preference loss and maps to `VALID_NO_CHANGE`, because ordinal preference is not objective completion evidence. Renderers retain the report-only interpretation for historical records that have `regressed: true` but no explicit state |
| `conclusive` | `false` when the comparison did not complete: errored runs, unmatched trajectories, or a summary that disagrees with its own `stimuli[].trials`. Integrity remains fail-closed across eligible and excluded stimuli |
| `underpowered` | `true` when a completed, `conclusive: true` comparison counted fewer than `minCredibleStimuli` preference-eligible distinct stimuli. An independently proven activation-contract failure takes headline precedence. For native-agent results, an objective baseline-pass/isolated-fail completion regression also takes precedence because it does not depend on preference sample size; that state clears `underpowered` so downstream renderers cannot label the objective regression indeterminate |
| `minCredibleStimuli` | The distinct-stimulus floor in force (5). See `eng/eval-quality/README.md` for why |
| `minCredibleTrials` | Compatibility alias for `minCredibleStimuli` |
| `meanScore` | Vally's magnitude-weighted mean preference over all compared stimuli, including dormancy (`much-better` ±1.0, `slightly-better` ±0.4), −1..1. **Triage only — not the gate** |
| `confidenceInterval` | `{ low, high, level: 0.95 }` — the 95% CI on `meanScore`, reported alongside it |
| `winRate`, `wins`, `ties`, `losses` | Authoritative preference-eligible stimulus-vote tally |
| `stimulusVoteCount` | Number of preference-eligible distinct stimuli that supplied a vote |
| `trialCount` | Compatibility alias for `stimulusVoteCount`; in schema version 4 it inherits the preference-eligible-only meaning |
| `erroredCount` | Raw comparison-judge runs that errored. Any unresolved error makes the verdict inconclusive |
| `comparisonTrialEvidence` | Pooled paired-run W/T/L across eligible and excluded stimuli, marked `gateEligible: false`; use it for reliability, not task breadth |
| `comparisonAttempts` | Retry telemetry. Successful first-attempt slots are frozen; only errored slots can be filled by attempt 2 |
| `errors[]` / `recoveredErrors[]` | Structured unresolved and recovered comparison failures, with phase, code, stimulus, trial, and attempt provenance |
| `scenarioEvidence` | One effective vote per preference-eligible stimulus after repeated runs are collapsed. Authoritative (`gateEligible: true`) |
| `excludedScenarioEvidence` | W/T/L summary for retained dormancy scenarios, marked `gateEligible: false` with exclusion reason `activation_contract_only` |
| `activationContract` | Explicit dormancy checks from isolated target-skill activation: count, satisfied, violated, pass state, failure names, and `unmatchedDormancyStimuli`. A violation or unmatched dormancy annotation blocks `passed` with `stateReason.code == "activation_contract_failed"` |
| `completionTransitions` | Baseline/treatment aggregate pass transitions across **all** stimuli, including preference-excluded dormancy. Report-only because Vally aggregate pass can include LLM grading |
| `failureClassification` | Skill targets only. `{ source, reason, isolated, plugin }`, where `isolated`/`plugin` sum every scenario's `failureClasses` plus `implementationActivationOnlyFailures` (`plugin` is `null` without a plugin variant; either is `null` when no failure classes were recorded). Diagnostic; it never changes the gate. See [Failure classes](#failure-classes) |
| `executionContext` | Execution provenance for this result: requested configuration, toolchain and tool-schema identity, and what each trial's native session log reports it ran with. See [Execution context](#execution-context) |
| `reason` | Human-readable summary of the above |
| `scenarios[]` | Per-scenario detail (below) |

### Scenario structure

Each scenario merges the compare preference for that stimulus with the absolute per-role runs.

| Field | Description |
|-------|-------------|
| `scenarioName` | The stimulus name from the eval spec |
| `meanScore` / `trials[]` | Compare preference for this stimulus and its per-trial `{ trialIndex, winner, magnitude, score, evidence, errored }`. Older artifacts may lack `trialIndex`; judge-only replay does not infer multi-trial slots from array order |
| `expectActivation` | Whether the target should activate; `false` marks an expected-dormancy stimulus |
| `preferenceGateEligible` / `preferenceGateExclusionReason` | Whether this scenario contributes a preference vote. Explicit dormancy is `false` / `activation_contract_only` |
| `timedOut` | Whether the skilled run hit its timeout |
| `agentActivationIsolated` / `agentActivationPlugin` | Agent targets only: exact target activation plus invoked/delegated agent names and event counts |
| `stimulusWork` | `{ kind, source, baselineRuns, baselineWriteRuns, baselineToolRuns }`. What the prompt requires, inferred from the skill-free baseline: `implementation` when at least half the baseline runs used a file-mutation tool, else `inspection` when at least half used any non-skill tool, else `answer`; `unknown` without baseline runs. Shell-only writes are not detected, so `implementation` is undercounted |
| `skillActivationIsolated` | Isolated activation telemetry: `activated`, `activatedRuns`, `continuedRuns`, `activationOnlyCompletions`, `failedActivationOnlyCompletions`, and `unclassifiedRuns`. `continuedRuns` requires an ordered non-skill tool call after skill activation. An activation-only completion is a normally completed run with no such post-activation call; the failed count includes only runs whose graders did not pass. Skill targets also carry `failureClasses` (per failed run, see [Failure classes](#failure-classes)) and `implementationActivationOnlyFailures`, which counts only `continuation`-class failures when `stimulusWork.kind` is `implementation`; tool and routing failures are excluded |
| `skillActivationPlugin` | The same telemetry for the whole-plugin run, filtered to named activation events for the target skill. Sibling-skill invocations do not set `activated` (present only when a plugin variant ran) |
| `baseline` | `{ judgeResult: { overallScore }, metrics }` — the skill-free control (`overallScore` is 0–5) |
| `skilledIsolated` | Same shape, for the isolated skilled run |
| `skilledPlugin` | Same shape, for the whole-plugin run (may be absent) |

`metrics` on each role includes executor usage
`{ wallTimeMs, tokenEstimate, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }`
and judge usage
`{ judgeInputTokens, judgeOutputTokens, judgeCacheReadTokens, judgeCacheWriteTokens }`.

### Failure classes

`failureClasses` counts an ungraded executor error (`status: "error"` with no
pass/fail grade) as one `failedRuns` and one `tool` failure. A timeout or
disconnect before grading is not evidence that the skill failed to activate.
Other ungraded records are not counted. For a failed grade
(`gradeResult.passed === false`) in a skill-target role, the first matching
class wins:

| Class | Rule | What it points at |
|-------|------|-------------------|
| `routing` | Target activation disagreed with the scenario's expectation (missed activation, or activation on a dormancy stimulus) | Skill description and trigger prompts |
| `tool` | The trajectory reported errors, or ended for any reason other than `completed` (timeout, simulation cap) | Runtime, tool, fixture, or harness |
| `continuation` | The run completed after only loading the target skill: no non-skill tool call followed activation | Model/runtime continuation after skill injection |
| `contentQuality` | Routing and execution were sound, yet graders failed (it continued after activation, or correctly stayed dormant) | Skill content, rubric, or task difficulty |
| `unclassified` | Activated, but the trajectory cannot show what followed | Missing trace evidence |

`failedRuns` is the sum of the five classes. `implementationActivationOnlyFailures`
counts only `continuation`-class failures on a stimulus whose
`stimulusWork.kind` is `implementation`. This follows the precedence above:
tool/execution errors and unexpected activation on a dormancy stimulus are
classified as `tool` and `routing`, respectively, and do not inflate the
implementation-stop count. Advisory and inspection prompts can legitimately
answer from skill content, so their activation-only failures are reported
separately. Agent and workflow targets carry no failure classes; their
activation is not skill routing.

### Execution context

`executionContext` records the identity needed to compare models, runtimes, and
skill revisions without guessing (schema version 1):

| Field | Description |
|-------|-------------|
| `requested` | `{ model, judgeModel, reasoningEffort, contextTier }` the adapter was told the run used. Effort and tier are `default` unless `--reasoning-effort` / `--context-tier` were passed |
| `identityManifest` | `{ status, generatedAt, platform }`. `status` is `loaded`, `not_provided`, or `unreadable` |
| `toolchain` | From `runtime-identity.json`: `vallyVersion`, `sdkVersion`, `copilotPackageVersion` (the CLI the PAT probe uses), `runtimeVersion` (the SDK-bundled runtime that runs trials), and `protocolVersion`. `null` when no manifest loaded |
| `toolSchemas` | Per model, the runtime's tool surface: `{ sha256, toolCount, toolNames }`. The hash covers each tool's name, namespaced name, description, parameter schema, and instructions, so any wording or schema change is visible. `null` when no manifest loaded |
| `observed` | Counts across every trial of this eval, read from each trial's native `session.start` and last top-level `assistant.message`: `runtimeVersions`, `producers`, `models`, `providerIds`, `apiProviders`, `reasoningEfforts`, `contextTiers`, `terminalPhases`, `modelChangeTrials`, and `trialsWithSessionLog` / `missingSessionLogs`. A missing reasoning effort or context tier is counted as `default` |
| `byVariant` | The same counts keyed by experiment variant name (by default `baseline`, `skilled`, and `plugin`; variants with no records are omitted) |
| `finishReason` | `{ available: false, reason }`. The runtime emits `assistant.usage` as an ephemeral event that is never persisted, so model finish reasons cannot be recovered; `terminalPhases` is the closest persisted signal |

Native session logs are joined to trials by trajectory ID: `results.jsonl`
`trajectory.id` equals the sibling `metadata.json` `trajectoryId`. The workflow
also indexes `_executor-retry/`, so recovered trials keep their provenance.

The workflow captures `runtime-identity.json` before the experiment with
`eng/evaluation-tools/runtime-identity.mjs`. It starts the same SDK and bundled
runtime that Vally uses, in an isolated `COPILOT_HOME`, and lists tools for the
executor and judge models. Capture failure only emits a warning; the adapter
then writes `toolchain` and `toolSchemas` as `null`. To capture it locally:

```powershell
node eng/evaluation-tools/runtime-identity.mjs --output runtime-identity.json --model gpt-5.3-codex --model claude-opus-4.6
```

### Schema version 5 compatibility

Schema version 5 adds `skillKind: agent` and agent activation/delegation fields.
It retains the version 4 meaning of the existing top-level preference
aliases (`wins`, `ties`, `losses`, `winRate`, `stimulusVoteCount`, and
`trialCount`) from all stimulus votes to preference-eligible stimulus votes.
Consumers that need the old all-stimulus view must read
`excludedScenarioEvidence` alongside `scenarioEvidence`, or use
`scenarios[]`/`comparisonTrialEvidence`.

No eval syntax migration is required: existing `tags.expect_activation: "false"`
annotations automatically become activation-contract-only evidence. The
authoring floor is intentionally stricter because dormancy no longer counts
toward five preference cases; `check_eval_quality.py` reports the eligible and
dormancy counts separately. Historical schema-version-3 results remain
readable and retain their original all-stimulus semantics.

Dormancy excludes a stimulus only from preference inference and expected
activation. It does not suppress objective task-completion evidence: if a
native-agent baseline completes and the isolated target run does not, the
adapter retains `native_completion_regression` even for
`tags.expect_activation: "false"`.

The adapter's zero-dependency YAML scanner follows PyYAML's Boolean spellings
for `false` (`false`/`False`/`FALSE`, `no`/`No`/`NO`, and
`off`/`Off`/`OFF`) and supports block and flow-mapping stimulus items.
An annotation that matches no observed stimulus is retained under
`activationContract.unmatchedDormancyStimuli` and fails the activation contract
so a rename, typo, or missing result cannot silently erase contract evidence.

### Adapter summary

`adapter-summary.json` is the result-set accounting record. It contains
`expectedEvalCount`, `observedEvalCount`, `writtenResultCount`, `missingEvals`,
`unexpectedEvals`, `invalidEvals`, and `measurementInvalidEvals`.
`measurementInvalidEvals` is the fail-closed subset: missing baseline or skilled
records, unresolved judge or pairing failures, malformed reports, and other
adapter failures. This includes an eval spec that the adapter cannot read:
without that file it cannot enforce `tags.expect_activation: "false"`, so it writes an
`eval_spec_unreadable` invalid verdict instead of assuming that every stimulus
should activate. The subset excludes only the explicit `underpowered`
eval-design state. The workflow requires this list to be empty and also checks
that the number of primary result files equals the exact pre-run manifest
count. A missing or invalid measurement cannot disappear while unrelated
results make the job look complete.

## Reaching the raw Vally output

The adapter's `results.json` is a summary. The uploaded artifact also contains the full Vally run under `artifacts/TestResults/vally/<entry>/`:

- `_experiment/<timestamp>/<variant>/results.jsonl` — one `trial-result` record per stimulus per variant, each with the full `trajectory` (`endReason`, `metrics.tokenUsage`, `metrics.skillActivationCount`, `toolCallCount`) and `gradeResult.score` (0–1).
- `_experiment/<timestamp>/executor-session-logs/**/{metadata.json,events.jsonl}` — the per-session event stream (prompts, tool calls, agent output). `metadata.json` carries `variant`, `stimulusName`, `evalName`/`evalFilePath`, `model`, and `status`. This is what powers the AGENTVIZ replay link in the PR comment.
- `_agent-evaluation/<timestamp>/{sessions.db,sessions/**/events.jsonl}` — native
  custom-agent runs, including target-agent invocation, nested delegation, skill
  invocation, tool calls, and usage events.

To see exactly what the agent did for a failing scenario, open its `events.jsonl` (match on `variant` + `stimulusName` in the sibling `metadata.json`).

Session replay publication is auxiliary on PR runs. Before downloading or
building replay data, the workflow performs a non-mutating `git push --dry-run`
to verify that `SKILLS_DATA_TOKEN` can authenticate for a write to
`dotnet/skills-data`. A missing, invalid, or read-only token emits a warning and
the PR report states that replay telemetry is unavailable, while authoritative
evaluation verdicts remain unchanged. Scheduled and main publishing stays
strict: the same publisher failure fails that workflow path.

## Result patterns and fixes

Work top-down; earlier categories often cause later ones.

### 0. Activation-only completion

Start from `failureClassification` to decide which layer failed before reading
any prose. `routing` failures point at the description, `tool` failures at the
runtime or fixture, `contentQuality` failures at skill content or the rubric,
and `continuation` failures at what happened after the skill was injected.

If the warnings contain `Implementation stop after skill activation`, an
implementation prompt (its skill-free baseline edited files) had a failed run
classified as `continuation`: it loaded the skill, made no non-skill tool call
afterwards, ended normally without a tool error, and failed its graders. That run
delivered no work. Inspect it first. Runs classified as `tool` or `routing` do
not contribute to this warning.

If the warnings contain `Activation-only stop`, the same pattern occurred on an
inspection or answer prompt, or where the work kind is unknown. Non-skill calls
before activation do not count as continuation. This is a distinct failure mode
from missing activation: the description routed successfully and the skill body
was injected, but execution did not continue. The PR summary uses each arm's
`failureClasses.continuation` for stop warnings and advice; it falls back to
`failedActivationOnlyCompletions` for older results without that classification.

Inspect the raw `events.jsonl` before changing skill prose:

1. Confirm the host issued another model request after the skill tool result.
2. Check whether the full skill body was injected and which message role carried
   it.
3. Inspect the next assistant message's phase/end reason and whether it returned
   a plan, clarification request, or success-shaped answer.
4. Compare the same prompt with explicit activation and with the skill body
   pasted directly into the task.
5. Compare `executionContext` across the runs: `observed.runtimeVersions`,
   `providerIds`, `reasoningEfforts`, `contextTiers`, `terminalPhases`, and the
   executor's `toolSchemas` hash. Different models receive different tool
   surfaces; for example, `gpt-5.3-codex` gets `apply_patch` and `rg` instead of
   `create`, `edit`, and `view`. Only compare stop rates between runs whose
   identity matches, or vary one factor at a time.

The telemetry is diagnostic and does not change the preference gate. Advice-only
tasks may legitimately answer after loading a skill, so only activation-only
runs that also fail their graders are surfaced as warnings.

#### Attributing a stop to the model, runtime, transcript, or skill

A rate from one scheduled run cannot separate these causes, because the model,
runtime, and skill revision usually change together. Use a controlled local
reproduction that varies one factor at a time on the same commit and runtime:

1. Pin the toolchain from `eng/evaluation-tools/package-lock.json`, and capture
   `runtime-identity.json` (see [Execution context](#execution-context)) for the
   models under test.
2. Run the affected eval for the suspect model and a control model with the same
   experiment file. Vary reasoning effort only through the experiment's
   `overrides.reasoning_effort` (or `EVAL_REASONING_EFFORT`); `vally experiment
   run` has no effort flag.
3. To test skill wording, run the old and new skill revisions against the same
   runtime by checking out the older `SKILL.md` into the isolated skill
   directory.
4. Adapt each run with `--execution-context runtime-identity.json` and the
   matching `--reasoning-effort`, then compare `implementationActivationOnlyFailures`
   and `failureClasses.continuation` per cell.

Read these patterns as hypotheses rather than causal conclusions. A stop that
follows one model across skill revisions and efforts is model-associated; it
may still come from that model's provider adapter or tool surface. Attribute it
to the model only after independently controlling those factors, including the
executor tool-schema hash. Similarly, runtime-, wording-, and transcript-associated
changes require otherwise matched cells before assigning a cause.

Issue [#1160](https://github.com/dotnet/skills/issues/1160) tracked a reported
GPT-5.3 Codex stop after activating `code-testing-agent` on runtime 1.0.80. In
scheduled run
[`44036624719`](https://github.com/dotnet/skills/actions/runs/44036624719)
(runtime 1.0.103, `openai-responses` provider, default effort and context tier),
0 of 40 GPT-5.3 Codex skilled and plugin trajectories for the renamed
`code-testing` skill stopped after activation; its 19 failed runs were all
`contentQuality`. Across retained dashboard runs, GPT-5.3 Codex's isolated
activation-only failure counts were in line with other executors rather than an
outlier. Because the skill was rewritten (#1177), the prompts changed (#1206),
and the runtime moved from 1.0.80 to 1.0.103 together, that observation does not
attribute the original stop; use the procedure above to do so.

### 1. Errored or missing trials (`state == "INVALID_INCONCLUSIVE"`)
The agent crashed, the model was unavailable, evidence was missing, or the comparison judge failed. Check `stateReason`, `errors[]`, `adapter-summary.json`, and the variant's `results.jsonl`/session logs. These are invalid measurements, not skill regressions. If a required variant produced no records, the adapter writes an explicit invalid result with `missing_baseline_records` or `missing_skilled_records`.

The workflow retries only required baseline or isolated-skilled executor records
whose exact failure is a Vally stimulus wall-clock timeout, a `session.idle`
timeout, or `Session disconnected while waiting for a response`. It reruns the
affected eval and variant up to two bounded times while exact retryable slots
remain unresolved, preserves all successful first-attempt and recovered slots,
and replaces only matching failed `shardKey` slots from the same normalized
eval path that succeed. A later pass cannot overwrite evidence recovered by an
earlier pass.
Every invocation uses a fresh output directory, so a retry that produces no
current output cannot reuse stale evidence from an earlier invocation. Records
without a `shardKey` remain invalid. Check
`executor-retry-summary.json` and the raw record's `executorRetry` field for
recovered attempts. A retryable failure that survives both targeted passes
remains measurement-invalid. `No response was returned. Send your message again
to retry.` remains ineligible because it can represent failures outside this
bounded SDK transport class. The summary is written before and after every
retry so an outer watchdog termination still leaves the active attempt and the
last completed accounting for diagnosis. The merged record retains the original
experiment provenance; `executorRetry.retryRunId` identifies the successful
retry run. Up to six eval/variant groups are retried, whole evals first by
failed slots; groups above that budget appear in `deferredGroups`. Recovery is
skipped (`skippedReason`) only when more than six groups are affected and more
than half of all baseline and skilled slots failed. No pass starts after the
40-minute budget, and a group whose last pass no longer fits the remaining time
is skipped while shorter groups continue (`timeBudgetExhausted`). Persistent transient failures, other
executor failures, deferred groups, and skipped recovery remain
measurement-invalid and keep the matrix leg red. The optional whole-plugin arm is report-only telemetry and is
not retried.

If Vally writes a JSON record that cannot satisfy the comparison schema, the
adapter emits `comparison_report_invalid` for that eval and continues the batch.
This preserves exact result accounting without treating malformed evidence as a
quality result.

For comparison-judge failures, inspect `errors[].code`. Known codes include
`judge_session_idle_timeout`, `judge_organization_disabled`,
`judge_authorization_failed` (the judge rejected its credential, for example
`Authorization error. Your credentials may be expired or invalid.`),
`judge_rate_limited`, and `judge_service_error`. The adapter makes one targeted retry. It keeps every
successful first-attempt judgment fixed and replaces only errored slots. A
recovered transient appears in `recoveredErrors[]`; an unresolved failure stays
in `errors[]` and makes the state invalid.

That first retry re-judges the whole slice, so one unlucky judge session can
stall on both attempts and strand a slot whose executor evidence is complete. A
second, narrower pass then re-judges each stranded slot on its own, using the
preserved executor trajectories for exactly that stimulus and trial. Read
`retrySummary.targetedRecovery` in the comparison report:

```json
{
  "maxSlots": 3,
  "plannedSlotCount": 1,
  "attemptedSlotCount": 1,
  "recoveredSlotCount": 1,
  "unresolvedSlotCount": 0,
  "skippedReason": null,
  "recoveredSlots": [{ "stimulusName": "...", "trialIndex": 0, "recoveredFrom": { "code": "judge_session_idle_timeout" } }],
  "unresolvedSlots": []
}
```

Only a slot that is still errored after the slice retry and whose latest
classification is transient is eligible, so `judge_organization_disabled`,
`judge_authorization_failed`, and
unrecognized codes are never re-judged. If the coarse slice retry process
crashed before it produced a report, the narrower pass may still use the
original transient classification, but only when the preserved baseline and
treatment trajectories are complete. A decided trial is never errored, so a
win, loss, tie, or dormancy outcome can never enter this pass.

Trajectory identity uses the adapter's canonical stimulus lookup
(`stimulus`, then `gradeResult.stimulusName`, then `stimulusName`) plus the
trial index encoded in `shardKey`. The baseline and treatment records must also
carry the expected variants across every record for the affected stimulus;
missing top-level variants use the source file as the arm identity, but any
explicit opposite-arm variant blocks recovery before re-judging a slot. A
recovered trial carries `targetedRecovery: true` and `recoveredFrom`. Anything
unexpected — no trajectory for either arm
(`targeted_slot_trajectory_missing`), duplicate trajectories
(`targeted_slot_trajectory_ambiguous`), an executor record that is not a
successful complete trial (`targeted_slot_trajectory_incomplete`), incorrect variant pairing
(`targeted_slot_variant_mismatch`), executor/comparison trial-index set drift
or executor records with duplicate/missing/unparseable shard-key trial identity
(`targeted_slot_trial_identity_mismatch`), a retry that returns the wrong number of trials
(`targeted_retry_result_ambiguous`), a retry trial with no valid winner or
numeric score (`targeted_retry_result_invalid`), a failed invocation
(`targeted_retry_invocation_failed`), or a repeat timeout — leaves the slot
errored and the eval measurement-invalid. `targeted_slot_trajectory_missing`
and `targeted_slot_trajectory_ambiguous` are separate codes on purpose: the
first means no preserved trajectory survives for the slot, the second means more
than one claims it, and they need different investigation.
`targeted_slot_trajectory_incomplete` means the record exists but its executor
run was not a successful completed trajectory; inspect that variant's
`results.jsonl` before investigating the judge. More than `maxSlots`
stranded slots is read as a judge outage: the pass is skipped entirely,
`skippedReason` explains why, and every slot counts as unresolved.

For native-agent results, `RunMetrics.errorCount` is diagnostic. Failed or
retried tool calls can coexist with completed output and a valid pairwise
judgment, so that counter alone does not invalidate a measurement. The adapter
fails closed only on terminal evidence: `scenario.executionError`, a missing
required arm, a timed-out arm, `failedRunCount > 0`, or a missing pairwise
result.

A required arm that hit its wall-clock limit is recovered before the adapter
runs. `retry-agent-timeouts.mjs` re-runs only that scenario, through the
evaluator's combined `--target` and `--scenario` filters, into its own results
directory, then swaps the fresh scenario record into the native results file.
The native agent name is validated as a single path segment before any timeout
lookup or retry/audit directory is created; unsafe names remain unresolved with
no retry filesystem writes.
This prevents a same-named scenario owned by another target from entering the
retry. Session databases are never merged, so every role/session record stays
unique and the rejudge pairing rules that reject duplicate completed roles are
unaffected. Read
`agent-timeout-retry-summary.json` for `recoveredScenarioCount`,
`unresolvedScenarioCount`, `ineligibleScenarioCount`,
`budgetSkippedScenarioCount`, `clearedAggregates`,
and a per-scenario reason. `plannedScenarioCount` counts every named required-arm
timeout before eligibility filtering; `ineligibleScenarioCount` identifies the
subset that also had another defect. Before launching a retry, the tool reads the eval's
effective timeout for that scenario (`constraints.max_duration` when present,
otherwise the eval default). Three arms plus setup/judge allowance must fit the
per-scenario recovery budget; otherwise the scenario is left invalid without
starting a retry that its outer watchdog cannot finish. A scenario is retried only
when a timeout is its sole defect: an `executionError`, a failed run, a missing
arm, missing boolean completion evidence, missing or malformed pairwise
judgment, or a measured negative improvement/routing failure from non-timed-out
baseline and isolated arms is never retried. A negative score from a baseline-
or isolated-arm timeout remains eligible because that score is contaminated by
the timeout being recovered.
More than two
timed-out scenarios is read as a systemic capacity problem before individual
budget filtering; nothing is retried and every scenario receives a diagnostic
attempt record.

After a scenario replacement, recovery recomputes the native completion and
isolated target-agent activation gates from every surviving scenario. A true
remaining execution error, unexpected activation, non-activation, or completion
regression remains fail-closed. Stale `failureKind` and `skillNotActivated`
values are cleared when the scenarios no longer support them. If stale
`skill_not_activated` had masked a surviving isolated completion regression,
recomputation restores `completion_regression`; cleared or replaced fields are
listed in `clearedAggregates`. The old bootstrap
`confidenceInterval`/`isSignificant` pair is cleared because the sample changed,
and `overfittingResult` is cleared because native agent evals do not produce that
assessment. The adapter independently derives completion and activation from the
scenario records, so legacy aggregate flags cannot reintroduce a false
regression.

Objective completion regression requires explicit
`baseline.metrics.taskCompleted == true` and
`skilledIsolated.metrics.taskCompleted == false`; a missing completion field is
measurement-invalid evidence, not proof of regression. A timeout with no
pairwise judgment is also recorded as ineligible and unresolved instead of
disappearing from retry accounting. When baseline and isolated arms both
completed, this objective regression also makes a plugin-only timeout
ineligible: recovery cannot replace the whole scenario and erase trustworthy
completion evidence. A native retry result is accepted
only when it contains exactly one verdict total, for the requested target, and
exactly one requested scenario. Pairwise evidence must contain an allowed
winner/magnitude plus rubric, reasoning, and position-swap consistency fields.

Retry runs first write outside `RESULTS_DIR`. This means a workflow `SIGTERM`
cannot leave a retry `results.json` where a recursive collector could mistake it
for an authoritative result. Each invocation uses a unique attempt directory,
so re-entry cannot read stale evidence from an older retry. The current attempt
must contain exactly one native `results.json`; zero or multiple aggregates
remain unresolved. When multiple aggregates collide, each is preserved as a
relative `retry-results.json` in the audit tree. After a retry process finishes, its `sessions.db`,
logs, and raw result (renamed `retry-results.json`) are copied under
`_agent-timeout-retry/` in the uploaded artifact. Recursive result discovery also
excludes that subtree as defense in depth. The single adapted
`<plugin>/agent.<name>/results.json` remains authoritative for counting,
consolidation, dashboard publication, and the workflow summary.

The workflow token preflight treats HTTP 429 and 402 quota exhaustion
(`quota_exceeded` or a monthly-quota message) as pool-candidate exhaustion and
tries another token. It also quarantines credentials when the Copilot CLI emits
the paired heading and token-environment lines from its no-authentication setup
block. Other service or configuration
failures remain terminal so token failover cannot hide them.

At the workflow level, exit code 124 with `Vally comparison watchdog expired`
means the remote comparison phase exceeded its 60-minute recovery budget.
Partial artifacts are uploaded for diagnosis but the result set remains invalid;
do not promote the completed subset to a skill result. Re-run the same commit
after checking whether the slowdown was transient.

An intermittent `ENOENT` for `.git/objects/maintenance.lock` while copying an
eval fixture is a fixture setup race, not model behavior. Disable automatic Git
maintenance and GC in the fixture repository before its baseline commit.

### 2. Timeouts (`scenario.timedOut == true`, `trajectory.endReason == "agent_timeout"`)
The agent didn't finish within the eval's `config.timeout`. Either the task is too large for the budget or the skill sent the agent down a slow path. Fixes: raise `config.timeout` in `eval.yaml` if the task legitimately needs more time (genuine code generation or repository exploration commonly needs 6–8 minutes plus headroom above observed successful runs), or tighten the skill so it converges faster.

### 3. Activation contract failed (`stateReason.code == "activation_contract_failed"`)

An explicit dormancy scenario (`tags.expect_activation: "false"`) activated the
isolated target skill. This is deterministic routing evidence, so it blocks a
pass even though the scenario's judge preference is excluded from the sign
test. Narrow the skill description or routing boundary. Plugin activation is
also target-specific; inspect the named `skill.invoked` event when isolated and
plugin routing differ.

### 4. Skill didn't activate (`skillActivationIsolated.activated == false`)
The skill was available but the agent never invoked it, so "skilled" ≈ "baseline" and no improvement is possible. Fixes: sharpen the skill's `description`/trigger phrasing in `SKILL.md` so the model recognizes when to use it, and make sure the eval prompt actually describes a task the skill targets.

### 5. Underpowered eval (`underpowered == true`)
Not a skill problem — an eval problem. The gate gives each preference-eligible distinct stimulus one vote. Explicit dormancy stimuli do not satisfy this floor; they are activation-contract evidence. Repeated runs collapse by majority direction and remain available as reliability evidence. The exact one-sided sign test cannot reach `p ≤ 0.05` on fewer than five discordant preference votes (`0.5⁴ = 0.0625`), so below `minCredibleStimuli` (5) **no possible preference record passes**, however good the skill is. An unexpected dormancy activation is still a definitive routing failure. A fully measured native-agent completion regression also overrides preference underpowering; timeout, execution, and comparison-invalid evidence remain `INVALID_INCONCLUSIVE`.

Do not "fix" the skill or raise `defaults.runs` in response to this. Add independent, discriminating stimuli. Vally defines stimuli as test cases and uses runs for pass rate, pass@k, pass^k, and flakiness. Its scoring guide recommends 3 runs for CI and 5–10 for nightly reliability measurement, but does not prescribe a distinct-stimulus count or sign-test alpha. `eng/eval-quality/check_eval_quality.py` fails any new eval below the five-stimulus floor and tracks grandfathered debt in `eng/eval-quality/underpowered-allowlist.txt`.

Clearing the floor is necessary, not sufficient. The sign test conditions on **discordant** (non-tie) stimulus votes, so an eval at exactly 5 stimuli only passes on a flawless 5W/0T/0L sweep. One tie leaves 4 discordant votes. Check `signTest.discordant`, not raw run volume, when a record with more wins than losses still fails.

### 6. No credible or practical net win
The judge didn't consistently prefer the skilled run over baseline.
- **All ties** are labeled **No preference**. Inspect the tie rationales and both arm outputs. If the behavior is genuinely equivalent, replace inert scenarios rather than increasing repeated runs.
- **Equal wins and losses** are labeled **Mixed evidence**. Compare the winning and losing scenarios to identify where the target helps versus hurts.
- **More wins than losses** are labeled **Improvement signal**, with **tie-limited** when fewer than five discordant tasks made a passing sign test impossible and **unproven** otherwise.
- **More losses than wins** use the corresponding **Baseline signal** labels. These are directional diagnostics, not a credible preference loss unless `preferenceRegressed` is true.
- **Statistically credible effects below the 20% practical floor** are labeled **Improvement too sparse** or **Baseline signal too sparse** according to direction.
- **`netWin <= 0`** — at least as many losses as wins. Either the skill isn't helping for these scenarios, or the baseline model is already strong here. If `preferenceRegressed` is `true`, the LLM judge credibly preferred baseline. This is report-only preference evidence, not an objective completion regression.
- **`netWin > 0` but `signTest.pValue > 0.05`** — a real but inconsistent signal: the skill wins some stimuli and ties or loses others. Ties hold the discordant vote count down. Add broader stimuli and make the skill help consistently.
- **`signTest.pValue <= 0.05` but `practicalSignificance.passed == false`** — the direction is statistically credible but too sparse to matter across tested tasks. For example, 100 distinct stimuli with `5W/95T/0L` have `p=0.03125` but only a 5% net win. Add discriminating stimuli or improve the skill.
- Do **not** read `meanScore` here. It is magnitude-weighted and reported for triage only; a verdict never turns on it (see `eng/eval-quality/README.md`, "Why the gate scores direction, not magnitude").
- Inspect `scenarios[].trials[].evidence` for the judge's reasoning on losses/ties, and compare the skilled vs baseline `events.jsonl` to see what the skill changed (or failed to change).

### 7. Completion-transition telemetry

`completionTransitions` counts aggregate `baselinePassed` and
`treatmentPassed` transitions from Vally compare for every stimulus, including
preference-excluded dormancy. It is not a hard gate:
Vally's aggregate pass can include LLM grader output, so it is not an objective
task-completion primitive. Do not infer an objective regression from
`completionTransitions.baselineOnly`.

The required objective primitive is tri-state per
`(eval, stimulus, trialIndex, arm)`: `true` only when all explicitly marked,
allowlisted deterministic completion graders pass; `false` when one explicitly
fails and none is missing or errored; otherwise `unknown`. It must use raw
per-grader details tied to explicit unique declarations in the parsed eval spec,
never aggregate pass, weights, thresholds, LLM graders, or human graders. One baseline-only
transition is only a candidate. `VALID_REGRESSION` additionally requires
conclusive paired confirmation at `p <= 0.05`, at least a 20% objective net
loss, and correction across multiple tested completion scenarios.

Official Vally `GraderResult` records expose broad `kind` taxonomy, not the
eval spec's grader `type`; `kind: "code"` does not prove deterministic
task-completion semantics. Evals also do not yet declare which graders are
completion invariants, and compare JSONL exposes only aggregate booleans.
Therefore the state remains reserved and the aggregate transition remains
report-only.

### Comparison slot identity

Comparison trials use `(stimulusName, trialIndex)` as the retry slot identity.
Repeated compare calls over the same persisted inputs must produce the same
indices. The adapter rejects missing or duplicate identities instead of pairing
trials by array position. Treat the index as scoped to one persisted experiment,
not as a durable ID across regenerated runs.

If compare writes a structured report but exits nonzero, the adapter still
reads the report so it can classify and retry errored slots. A nonzero exit with
no report remains an invocation failure.

### 8. Quality looks fine but the skill still fails the gate
The gate is a **preference** comparison, not an absolute score. A high `skilledIsolated.judgeResult.overallScore` that isn't clearly better than `baseline.judgeResult.overallScore` will not pass. Focus on the *delta* over baseline, not the absolute number.

## Re-running

Push the fix, then bind the new run to its exact commit:

1. **Recommended:** open **Files changed → Review changes**, enter `/evaluate`,
   and submit the review. GitHub supplies the reviewed commit ID.
2. **PR conversation:** comment `/evaluate <new-head-sha>`. A bare conversation
   comment does not run an evaluation because `issue_comment` has no trusted
   commit identity.

For a transient retry without a code change, use the exact SHA printed in the
result comment. The workflow regenerates the verdicts and updates the PR
comment.
