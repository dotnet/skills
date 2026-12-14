#!/usr/bin/env node

/**
 * Consolidate per-skill adapter results into either a compact PR comment or a
 * complete workflow summary. The compact view answers what happened, why, and
 * what to do next. The full view keeps the triage metrics and every detail.
 */

import { appendFileSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { classifyNoChangeEvidence, trialDirection } from "./adapt.mjs";
import { compareLkg, formatLkg } from "./compare-lkg.mjs";

const { values: opts, positionals } = parseArgs({
  options: {
    format: { type: "string", default: "full" },
    output: { type: "string" },
    root: { type: "string" },
    commit: { type: "string" },
    base: { type: "string" },
    "tooling-sha": { type: "string" },
    "dashboard-ref": { type: "string" },
    matrix: { type: "string" },
    help: { type: "boolean", default: false },
  },
  allowPositionals: true,
  strict: true,
});

if (opts.help || !["full", "simple", "lkg"].includes(opts.format)) {
  console.log(`Usage:
  node consolidate.mjs --format <full|simple|lkg> [--output <file>] [--root <dir>] [--commit <sha>] [<results.json>...]

Consolidates per-target results.json into a markdown summary table.

Options:
  --format <full|simple|lkg>  full: all metrics and details (workflow summary).
                          simple: decision and repair view (PR comment).
                          lkg: compare against dashboard history; requires --base, --tooling-sha and --dashboard-ref.
  --output <file>         Write markdown here (default: stdout).
  --root <dir>            Recursively discover results.json and
                          adapter-summary.json under this directory.
  --commit <sha>          Show the exact evaluated commit in the report.
  --matrix <json>         Matrix entries used to identify scoped LKG canaries.
  --help                  Show this help`);
  process.exit(opts.help ? 0 : 1);
}

// The agent timeout-retry tree holds a second, narrower native copy of one
// scenario, kept only for audit. It is never a skill result, so a recursive
// walk must step over it — the same exclusion the workflow collectors apply.
const EXCLUDED_DIRECTORIES = new Set(["_agent-timeout-retry"]);

function findNamedFiles(dir, fileName) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRECTORIES.has(entry.name)) continue;
      out.push(...findNamedFiles(full, fileName));
    } else if (entry.name === fileName) out.push(full);
  }
  return out;
}

const resultFiles = [...positionals];
const summaryFiles = [];
if (opts.root) {
  try {
    if (statSync(opts.root).isDirectory()) {
      resultFiles.push(...findNamedFiles(opts.root, "results.json"));
      summaryFiles.push(...findNamedFiles(opts.root, "adapter-summary.json"));
    }
  } catch (error) {
    if (opts.format === "lkg") throw error;
    // A missing root is reported as an empty result set below.
  }
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    console.error(
      `::warning::consolidate: failed to read ${label} ${file}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

const canaryArtifacts = new Set((opts.matrix === undefined ? [] : JSON.parse(opts.matrix))
  .filter((entry) => entry.canary_stimuli != null)
  .map((entry) => `vally-results-${entry.name}`));
const verdicts = [];
for (const file of [...new Set(resultFiles)]) {
  const data = readJson(file, "result");
  if (!data) {
    if (opts.format === "lkg") throw new Error(`Cannot compare unreadable result: ${file}`);
    continue;
  }
  for (const verdict of data.verdicts ?? []) {
    verdicts.push({
      ...verdict,
      plugin: basename(dirname(dirname(file))),
      isCanary: canaryArtifacts.has(basename(dirname(dirname(dirname(file))))),
      model: verdict.model ?? data.model ?? "unknown",
      judgeModel: verdict.judgeModel ?? data.judgeModel ?? "unknown",
    });
  }
}

const adapterSummaries = [...new Set(summaryFiles)]
  .map((file) => readJson(file, "adapter summary"))
  .filter(Boolean);

verdicts.sort(
  (a, b) =>
    String(a.skillName ?? "").localeCompare(String(b.skillName ?? ""))
    || String(a.model ?? "").localeCompare(String(b.model ?? "")),
);

if (opts.format === "lkg") {
  if (!verdicts.length) throw new Error("No verdicts available for LKG comparison");
  const rows = compareLkg(verdicts, {
    base: opts.base,
    head: opts.commit,
    toolingSha: opts["tooling-sha"],
    dashboardRef: opts["dashboard-ref"],
  });
  const markdown = formatLkg(rows);
  if (opts.output) writeFileSync(opts.output, markdown);
  else process.stdout.write(markdown);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `lkg=${rows.some((row) => row.regressed) ? "regression" : "clear"}\n`);
  }
  process.exit(0);
}

function mean(nums) {
  const values = nums.filter((n) => typeof n === "number" && Number.isFinite(n));
  return values.length
    ? values.reduce((sum, value) => sum + value, 0) / values.length
    : null;
}

function roleQuality(verdict, role) {
  return mean(
    (verdict.scenarios ?? []).map((scenario) => scenario?.[role]?.judgeResult?.overallScore),
  );
}

function fmtQuality(value) {
  return value === null ? "—" : `${value.toFixed(1)}/5`;
}

function pct(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
}

function countNoun(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

const STATE = Object.freeze({
  PASS: "VALID_PASS",
  REGRESSION: "VALID_REGRESSION",
  NO_CHANGE: "VALID_NO_CHANGE",
  INVALID: "INVALID_INCONCLUSIVE",
});

function verdictState(verdict) {
  if (Object.values(STATE).includes(verdict.state)) return verdict.state;
  if (verdict.conclusive === false || verdict.underpowered === true) return STATE.INVALID;
  if (verdict.passed === true) return STATE.PASS;
  return STATE.NO_CHANGE;
}

function isIndeterminate(verdict) {
  return verdictState(verdict) === STATE.INVALID;
}

function isObjectiveRegression(verdict) {
  return verdictState(verdict) === STATE.REGRESSION;
}

function isPreferenceRegression(verdict) {
  return verdict.preferenceRegressed === true
    || (verdict.regressed === true
      && (verdict.state == null || verdict.state === STATE.NO_CHANGE));
}

function hasActivationContractFailure(verdict) {
  return verdict.activationContract?.evaluated !== false
    && verdict.activationContract?.passed === false;
}

function td(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function html(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function fmtOverfit(verdict) {
  const result = verdict.overfittingResult;
  if (!result?.severity) return "—";
  const icon = { Low: "✅", Moderate: "🟡", High: "🔴" }[result.severity] ?? "—";
  const score = typeof result.score === "number" ? ` ${result.score.toFixed(2)}` : "";
  return `${icon}${score}`;
}

function targetActivation(verdict, scenario, arm) {
  if (verdict.skillKind === "agent" || verdict.skillKind === "workflow") {
    return arm === "isolated"
      ? scenario?.agentActivationIsolated
      : scenario?.agentActivationPlugin;
  }
  return arm === "isolated"
    ? scenario?.skillActivationIsolated
    : scenario?.skillActivationPlugin;
}

function activationStats(verdict) {
  const expected = (verdict.scenarios ?? []).filter(
    (scenario) => scenario?.expectActivation !== false,
  );
  if (expected.length === 0) return null;
  const total = expected.length;
  const isolated = expected.filter(
    (scenario) => targetActivation(verdict, scenario, "isolated")?.activated,
  ).length;
  const hasPlugin = expected.some(
    (scenario) => targetActivation(verdict, scenario, "plugin") != null,
  );
  const plugin = hasPlugin
    ? expected.filter(
        (scenario) => targetActivation(verdict, scenario, "plugin")?.activated,
      ).length
    : null;
  return {
    total,
    isolated,
    plugin,
    hasMissing: isolated < total || (plugin !== null && plugin < total),
  };
}

function activationCell(verdict) {
  const stats = activationStats(verdict);
  if (!stats) return "—";
  const plugin = stats.plugin === null ? "" : `; plugin ${stats.plugin}/${stats.total}`;
  return `isolated ${stats.isolated}/${stats.total}${plugin}`;
}

function continuationFailures(activation) {
  return activation?.failureClasses?.continuation ?? activation?.failedActivationOnlyCompletions ?? 0;
}

function postActivationStats(verdict) {
  const scenarios = verdict.scenarios ?? [];
  const expected = scenarios.filter(
    (scenario) => scenario?.expectActivation !== false,
  );
  const sum = (list, role, count) => list.reduce(
    (total, scenario) => total + count(scenario?.[role]),
    0,
  );
  const implementationStops = (activation) => Math.min(
    continuationFailures(activation),
    activation?.implementationActivationOnlyFailures ?? 0,
  );
  const isolatedFailures = sum(expected, "skillActivationIsolated", continuationFailures);
  const pluginFailures = sum(scenarios, "skillActivationPlugin", continuationFailures);
  const isolatedImplementationFailures = sum(expected, "skillActivationIsolated", implementationStops);
  const pluginImplementationFailures = sum(scenarios, "skillActivationPlugin", implementationStops);
  return {
    isolatedFailures,
    pluginFailures,
    isolatedImplementationFailures,
    pluginImplementationFailures,
    isolatedOtherFailures: isolatedFailures - isolatedImplementationFailures,
    pluginOtherFailures: pluginFailures - pluginImplementationFailures,
    hasImplementationFailures:
      isolatedImplementationFailures > 0 || pluginImplementationFailures > 0,
    hasFailures: isolatedFailures > 0 || pluginFailures > 0,
  };
}

function scenarioStats(scenario) {
  let { netWin, wins, ties, losses } = scenario;
  if (typeof netWin !== "number") {
    const trials = (scenario.trials ?? []).filter((trial) => !trial.errored);
    wins = trials.filter((trial) => trialDirection(trial) > 0).length;
    losses = trials.filter((trial) => trialDirection(trial) < 0).length;
    ties = trials.length - wins - losses;
    netWin = trials.length ? (wins - losses) / trials.length : 0;
  }
  return {
    netWin,
    wins: wins ?? 0,
    ties: ties ?? 0,
    losses: losses ?? 0,
  };
}

function isWeakOrWarningScenario(verdict, scenario) {
  const { netWin } = scenarioStats(scenario);
  const isolatedActivation = targetActivation(verdict, scenario, "isolated");
  const pluginActivation = targetActivation(verdict, scenario, "plugin");
  return netWin <= 0
    || scenario?.timedOut === true
    || continuationFailures(scenario?.skillActivationIsolated) > 0
    || continuationFailures(scenario?.skillActivationPlugin) > 0
    || (scenario?.expectActivation === false
      && isolatedActivation?.activated === true)
    || (scenario?.expectActivation !== false
      && (!isolatedActivation?.activated
        || (pluginActivation != null && !pluginActivation.activated)));
}

function scenarioTable(verdict, weakOnly = false) {
  const scenarios = (verdict.scenarios ?? []).filter(
    (scenario) => !weakOnly || isWeakOrWarningScenario(verdict, scenario),
  );
  if (scenarios.length === 0) return [];
  const rows = [
    weakOnly ? "**Weak or warning scenarios:**" : "**Scenario evidence:**",
    "",
    "| Scenario | Preference gate | Net win | Δ Pref | Runs (W/T/L) |",
    "|---|---|---|---|---|",
  ];
  for (const scenario of scenarios) {
    const { netWin, wins, ties, losses } = scenarioStats(scenario);
    const icon = netWin > 0 ? "▲" : netWin < 0 ? "▼" : "=";
    const magnitude = typeof scenario.meanScore === "number" ? scenario.meanScore : 0;
    const eligibility = scenario.preferenceGateEligible === false
      ? "Excluded (activation contract)"
      : "Eligible";
    rows.push(
      `| ${icon} ${td(html(scenario.scenarioName))} | ${eligibility} | ${pct(netWin)} | ${pct(magnitude)} | ${wins}/${ties}/${losses} |`,
    );
  }
  return rows;
}

function representativeEvidence(verdict) {
  const scenarios = [...(verdict.scenarios ?? [])].sort((left, right) => {
    const priority = (scenario) => {
      if (scenario.preferenceGateEligible !== false) return 0;
      if (targetActivation(verdict, scenario, "isolated")?.activated === true) return 1;
      return 2;
    };
    return priority(left) - priority(right);
  });
  for (const scenario of scenarios) {
    if (!isWeakOrWarningScenario(verdict, scenario)) continue;
    const trials = (scenario.trials ?? []).filter((trial) => !trial.errored);
    const trial = trials.find((candidate) => trialDirection(candidate) < 0)
      ?? trials.find((candidate) => trialDirection(candidate) === 0);
    const evidence = trial?.evidence;
    if (typeof evidence !== "string" || evidence.trim().length === 0) continue;
    const compact = evidence.replace(/\s+/g, " ").trim();
    const excerpt = compact.length > 280 ? `${compact.slice(0, 277)}...` : compact;
    return [
      "**Illustrative judge evidence:**",
      "",
      `- <code>${html(scenario.scenarioName)}</code>: <code>${html(excerpt)}</code>`,
      "",
      "_This is one example, not the aggregate verdict. Open Full Results for every judgment._",
    ];
  }
  return [];
}

function noChangeDiagnosis(verdict) {
  if (verdict.noChangeDiagnosis) return verdict.noChangeDiagnosis;
  const evidence = verdict.signTest ?? verdict.scenarioEvidence;
  if (!evidence) return null;
  const wins = evidence.wins ?? verdict.wins ?? 0;
  const ties = evidence.ties ?? verdict.ties ?? 0;
  const losses = evidence.losses ?? verdict.losses ?? 0;
  const discordant = evidence.discordant ?? wins + losses;
  return classifyNoChangeEvidence({
    wins,
    ties,
    losses,
    discordant,
    minCredibleStimuli: verdict.minCredibleStimuli,
    reasonCode: verdict.stateReason?.code,
  });
}

function resultLabel(verdict) {
  if (isIndeterminate(verdict)) {
    return verdict.underpowered === true
      ? "⚠️ Underpowered"
      : "⚠️ Invalid / inconclusive";
  }
  if (verdictState(verdict) === STATE.PASS) return "✅ Improved";
  if (isObjectiveRegression(verdict)) return "🔻 Objective regression";
  if (hasActivationContractFailure(verdict)) return "⛔ Activation contract failed";
  if (isPreferenceRegression(verdict)) return "📉 Preference loss (report only)";
  if (verdictState(verdict) === STATE.NO_CHANGE) {
    return {
      all_ties: "➖ No preference",
      mixed: "➖ Mixed evidence",
      positive_tie_limited: "➖ Improvement signal, tie-limited",
      positive_unproven: "➖ Improvement signal, unproven",
      negative_tie_limited: "➖ Baseline signal, tie-limited",
      negative_unproven: "➖ Baseline signal, unproven",
      positive_sparse: "➖ Improvement too sparse",
      negative_sparse: "➖ Baseline signal too sparse",
    }[noChangeDiagnosis(verdict)] ?? "➖ Not proven improved";
  }
  return "➖ Not proven improved";
}

function gateEvidence(verdict) {
  const evidence = verdict.scenarioEvidence ?? verdict.signTest;
  const wins = verdict.signTest?.wins ?? evidence?.wins ?? verdict.wins ?? 0;
  const ties = verdict.signTest?.ties ?? evidence?.ties ?? verdict.ties ?? 0;
  const losses = verdict.signTest?.losses ?? evidence?.losses ?? verdict.losses ?? 0;
  const count = verdict.stimulusVoteCount ?? evidence?.count ?? wins + ties + losses;
  if (!count) return "No gate-eligible evidence";
  const discordant = verdict.signTest?.discordant ?? wins + losses;
  const pValue = typeof verdict.signTest?.pValue === "number"
    ? verdict.signTest.pValue.toFixed(3)
    : "—";
  const excluded = verdict.excludedScenarioEvidence?.count ?? 0;
  const exclusion = excluded ? `; ${excluded} dormancy excluded` : "";
  return `n=${count}; ${wins}W/${ties}T/${losses}L; d=${discordant}; p=${pValue}; net ${pct(verdict.netWin)}${exclusion}`;
}

function warningParts(verdict) {
  const warnings = [];
  if (hasActivationContractFailure(verdict)) {
    warnings.push(
      `Dormancy contract: ${verdict.activationContract.violated} unexpected activation(s)`,
    );
  }
  const unmatchedDormancy = verdict.activationContract?.unmatchedDormancyStimuli?.length ?? 0;
  if (unmatchedDormancy > 0) {
    warnings.push(`${countNoun(unmatchedDormancy, "dormancy annotation")} unmatched`);
  }
  const activation = activationStats(verdict);
  if (activation?.hasMissing) warnings.push(`Activation: ${activationCell(verdict)}`);
  const postActivation = postActivationStats(verdict);
  if (postActivation.isolatedImplementationFailures > 0) {
    warnings.push(
      `Implementation stop after skill activation: isolated ${countNoun(postActivation.isolatedImplementationFailures, "failed run")}`,
    );
  }
  if (postActivation.pluginImplementationFailures > 0) {
    warnings.push(
      `Implementation stop after skill activation: plugin ${countNoun(postActivation.pluginImplementationFailures, "failed run")}`,
    );
  }
  if (postActivation.isolatedOtherFailures > 0) {
    warnings.push(
      `Activation-only stop: isolated ${countNoun(postActivation.isolatedOtherFailures, "failed run")}`,
    );
  }
  if (postActivation.pluginOtherFailures > 0) {
    warnings.push(
      `Activation-only stop: plugin ${countNoun(postActivation.pluginOtherFailures, "failed run")}`,
    );
  }
  const timeoutCount = (verdict.scenarios ?? []).filter(
    (scenario) => scenario?.timedOut === true,
  ).length;
  if (timeoutCount > 0) warnings.push(countNoun(timeoutCount, "timeout"));
  const recovered = verdict.recoveredErrors?.length ?? 0;
  if (recovered > 0) warnings.push(`${countNoun(recovered, "judge slot")} recovered`);
  const unresolved = verdict.errors?.length ?? 0;
  if (unresolved > 0) warnings.push(`${countNoun(unresolved, "unresolved error")}`);
  return warnings;
}

function warningCell(verdict) {
  const warnings = warningParts(verdict);
  return warnings.length ? warnings.join("; ") : "—";
}

function hasActionableWarning(verdict) {
  return warningParts(verdict).length > 0
    || ["Moderate", "High"].includes(verdict.overfittingResult?.severity);
}

function nextAction(verdict) {
  const state = verdictState(verdict);
  const reasonCode = verdict.stateReason?.code ?? "";
  if (state === STATE.INVALID) {
    if (verdict.underpowered === true) {
      return "Predeclare more independent, discriminating stimuli; repeated runs do not add power.";
    }
    if (/judge|organization|rate_limit|session_idle/.test(reasonCode)
        || (verdict.errors ?? []).some((error) => /judge|organization|rate_limit|session_idle/.test(error.code ?? ""))) {
      return "Fix the listed judge or service error, then rerun the exact commit.";
    }
    if (/missing|unexpected|accounting|identity|malformed|duplicate/.test(reasonCode)) {
      return "Fix result production or identity accounting before judging skill quality.";
    }
    return "Inspect the comparison errors and restore complete paired evidence before rerunning.";
  }
  if (state === STATE.REGRESSION) {
    return "Inspect objective completion losses and fix them before merge.";
  }
  if (hasActivationContractFailure(verdict)) {
    return "Narrow skill routing so the listed off-target scenarios stay dormant.";
  }
  const postActivation = postActivationStats(verdict);
  if (postActivation.hasImplementationFailures) {
    return "Inspect implementation prompts that ended after only loading the skill before rewriting skill content; compare executionContext across models to separate model, runtime, and skill causes.";
  }
  if (postActivation.hasFailures) {
    return "Inspect activation-only failed runs before rewriting skill content; the model stopped after loading a skill.";
  }
  if (isPreferenceRegression(verdict)) {
    return "Inspect losing stimuli and fix skill behavior; this is not objective completion proof.";
  }
  if (state === STATE.NO_CHANGE) {
    switch (noChangeDiagnosis(verdict)) {
      case "all_ties":
        return "Inspect tie rationales and arm outputs; replace inert scenarios rather than adding repeated runs.";
      case "mixed":
        return "Compare winning and losing scenarios to isolate where the target helps versus hurts.";
      case "positive_tie_limited":
        return "The signal favors the target, but ties leave too few discordant tasks; inspect ties and predeclare more discriminating breadth.";
      case "positive_unproven":
        return "The signal favors the target but is inconsistent; inspect tied or lost scenarios and fix weak behavior.";
      case "negative_tie_limited":
        return "Evidence leans baseline but is not credible; inspect losses and make tied tasks discriminate.";
      case "negative_unproven":
        return "Evidence leans baseline but is not credible; inspect losing scenarios for recurring defects.";
      case "positive_sparse":
        return "The improvement is credible but affects too few tested tasks; improve coverage across predeclared breadth.";
      case "negative_sparse":
        return "The baseline lean is credible but too sparse for the practical-loss floor; inspect the losses for recurring defects.";
      default:
        return reasonCode === "practical_effect_below_floor"
          ? "Inspect the sparse effect before changing the target or eval."
          : "Inspect tied or lost stimuli and fix inconsistent target behavior.";
    }
  }

  const actions = [];
  const activation = activationStats(verdict);
  if (activation?.hasMissing) actions.push("Fix activation gaps");
  if (postActivationStats(verdict).hasImplementationFailures) {
    actions.push("Inspect implementation stops after activation");
  } else if (postActivationStats(verdict).hasFailures) {
    actions.push("Inspect activation-only stops");
  }
  if ((verdict.scenarios ?? []).some((scenario) => scenario?.timedOut === true)) {
    actions.push("Inspect timeouts");
  }
  if (["Moderate", "High"].includes(verdict.overfittingResult?.severity)) {
    actions.push("Review overfit evidence");
  }
  if ((verdict.recoveredErrors?.length ?? 0) > 0) actions.push("Review recovered judge slots");
  return actions.length ? `${actions.join("; ")}.` : "None.";
}

function sumSummaryField(field) {
  return adapterSummaries.reduce(
    (sum, summary) => sum + (Number.isFinite(summary?.[field]) ? summary[field] : 0),
    0,
  );
}

const passedCount = verdicts.filter((verdict) => verdictState(verdict) === STATE.PASS).length;
const underpoweredCount = verdicts.filter(
  (verdict) => isIndeterminate(verdict) && verdict.underpowered === true,
).length;
const invalidCount = verdicts.filter(
  (verdict) => isIndeterminate(verdict) && verdict.underpowered !== true,
).length;
const regressedCount = verdicts.filter(isObjectiveRegression).length;
const activationContractFailureCount = verdicts.filter(
  (verdict) => !isIndeterminate(verdict)
    && !isObjectiveRegression(verdict)
    && hasActivationContractFailure(verdict),
).length;
const preferenceRegressedCount = verdicts.filter(
  (verdict) =>
    !isIndeterminate(verdict)
    && !isObjectiveRegression(verdict)
    && !hasActivationContractFailure(verdict)
    && isPreferenceRegression(verdict),
).length;
const noChangeCount = verdicts.length
  - passedCount
  - underpoweredCount
  - invalidCount
  - regressedCount
  - activationContractFailureCount
  - preferenceRegressedCount;
const targetCount = new Set(
  verdicts.map((verdict) => `${verdict.skillKind ?? "skill"}:${verdict.skillName}`),
).size;
const models = [...new Set(verdicts.map((verdict) => verdict.model))];
const judges = [...new Set(verdicts.map((verdict) => verdict.judgeModel))];
const objectiveGateEnabled = regressedCount > 0
  || verdicts.some((verdict) => verdict.completionTransitions?.gateEligible === true);
const isFull = opts.format === "full";

const compactHeader = [
  "Target",
  "Model",
  "Verdict",
  "Gate evidence",
  "Overfit",
  "Warnings",
  "Next action",
];
const fullHeader = [
  "Target",
  "Model",
  "Verdict",
  "Gate evidence",
  "Δ Pref",
  "Quality (Isolated)",
  "Quality (Plugin)",
  "Baseline",
  "Overfit",
  "Warnings",
  "Next action",
];
const header = isFull ? fullHeader : compactHeader;
const hasWorkflows = verdicts.some((verdict) => verdict.skillKind === "workflow");
const lines = [hasWorkflows
  ? "## 📊 Skill, Agent, and Workflow Evaluation Results"
  : "## 📊 Skill and Agent Evaluation Results", ""];
if (hasWorkflows) {
  lines.push("Workflow results measure offline prompt decisions and proposed outputs, not live Actions jobs or publication.", "");
}

lines.push(
  `${countNoun(verdicts.length, "model/target result")} across `
  + `${countNoun(targetCount, "target")} and ${countNoun(models.length, "model")} — `
  + `✅ **${passedCount} improved**, ➖ **${countNoun(noChangeCount, "result")} without a clear winner**, `
  + `⚠️ **${underpoweredCount + invalidCount} invalid or underpowered**, `
  + `⛔ **${countNoun(activationContractFailureCount, "activation contract failure")}**, `
  + `📉 **${preferenceRegressedCount} preference losses (report only)**`
  + `${regressedCount > 0 ? `, 🔻 **${regressedCount} objective regressions**` : ""}.`,
);

const metadata = [];
if (opts.commit) metadata.push(`evaluated commit \`${td(opts.commit)}\``);
if (judges.length === 1) metadata.push(`judge \`${td(judges[0])}\``);
else if (judges.length > 1) metadata.push(`${judges.length} judge models`);
if (metadata.length > 0) {
  lines.push("");
  lines.push(`**Measurement identity:** ${metadata.join("; ")}.`);
}

if (adapterSummaries.length > 0) {
  const recovered = verdicts.reduce(
    (sum, verdict) => sum + (verdict.recoveredErrors?.length ?? 0),
    0,
  );
  const unresolved = verdicts.reduce(
    (sum, verdict) => sum + (verdict.errors?.length ?? 0),
    0,
  );
  lines.push("");
  lines.push(
    `**Measurement health:** ${sumSummaryField("expectedEvalCount")} expected / `
    + `${sumSummaryField("observedEvalCount")} observed / `
    + `${sumSummaryField("writtenResultCount")} written; `
    + `${sumSummaryField("missingEvalCount")} missing, `
    + `${sumSummaryField("unexpectedEvalCount")} unexpected, `
    + `${sumSummaryField("invalidEvalCount")} invalid; `
    + `${countNoun(recovered, "recovered comparison error slot")} and `
    + `${countNoun(unresolved, "unresolved comparison error slot")}.`,
  );
}

lines.push("");
if (objectiveGateEnabled) {
  lines.push(
    `**Objective completion gate:** enabled; ${countNoun(regressedCount, "result")} `
    + `${regressedCount === 1 ? "shows" : "show"} a proven objective regression.`,
  );
} else {
  lines.push(
    "**Objective completion gate:** not enabled. Aggregate completion transitions are telemetry only, so this report does not claim that zero objective regressions were proven.",
  );
}
lines.push("");
lines.push(
  "A result passes only when preference-eligible distinct-stimulus votes have aggregate net win "
  + "of at least 20% and an exact one-sided sign-test result of `p ≤ 0.05`, and every explicit "
  + "dormancy activation contract passes. Repeated runs measure reliability only.",
);
lines.push("");

if (verdicts.length === 0) {
  lines.push("_No target verdicts were produced._");
} else {
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`|${header.map(() => "---").join("|")}|`);
  for (const verdict of verdicts) {
    const common = [
      html(verdict.skillName),
      html(verdict.model),
      resultLabel(verdict),
      gateEvidence(verdict),
    ];
    const cells = isFull
      ? [
          ...common,
          pct(verdict.meanScore),
          fmtQuality(roleQuality(verdict, "skilledIsolated")),
          fmtQuality(roleQuality(verdict, "skilledPlugin")),
          fmtQuality(roleQuality(verdict, "baseline")),
          fmtOverfit(verdict),
          warningCell(verdict),
          nextAction(verdict),
        ]
      : [
          ...common,
          fmtOverfit(verdict),
          warningCell(verdict),
          nextAction(verdict),
        ];
    lines.push(`| ${cells.map(td).join(" | ")} |`);
  }
  lines.push("");

  lines.push("<details><summary>ℹ️ How to read this report</summary>");
  lines.push("");
  lines.push("- **✅ Improved** — the result passed both the statistical gate and the 20% practical net-win floor.");
  lines.push("- **➖ No clear winner** — the result is valid but did not pass both gates. The label distinguishes all ties, mixed evidence, directional but unproven evidence, and credible effects below the practical floor.");
  lines.push("- **⚠️ Invalid / underpowered** — the gate withheld a quality verdict. Fix the measurement before judging the target.");
  lines.push("- **⛔ Activation contract failed** — the isolated target activated on an explicit dormancy scenario. Dormancy preference is excluded, but this routing failure still blocks a pass.");
  lines.push("- **📉 Preference loss** — the LLM judge credibly preferred baseline. It is report-only, not objective completion proof.");
  lines.push("- **Gate evidence** — `n` preference-eligible distinct-stimulus votes, W/T/L stimulus votes, `d` discordant votes, exact one-sided `p`, net win, and the count of separately retained dormancy stimuli. The `p` value applies to one model/target result; no matrix-wide multiple-comparison correction is applied.");
  lines.push("- **Overfit** — overfitting-judge severity (✅ Low, 🟡 Moderate, 🔴 High, — none) and score.");
  lines.push("- **Warnings** — activation, timeout, retry recovery, or unresolved comparison conditions that need attention.");
  if (isFull) {
    lines.push("- **Δ Pref** — magnitude-weighted LLM preference, shown for triage only and not used by the gate.");
    lines.push("- **Quality / Baseline** — mean absolute judge score from 0–5. These are triage metrics, not the pass statistic.");
  }
  lines.push("- Do not add repeated runs to increase statistical power. Do not add stimuli after seeing a near-pass unless the new breadth is predeclared for a new experiment.");
  lines.push("</details>");
  lines.push("");

  const COMMENT_BUDGET = 63000;
  const candidates = isFull
    ? verdicts
    : verdicts.filter(
        (verdict) => verdictState(verdict) !== STATE.PASS || hasActionableWarning(verdict),
      );
  const rank = (verdict) => {
    if (isObjectiveRegression(verdict)) return 0;
    if (isIndeterminate(verdict)) return 1;
    if (hasActivationContractFailure(verdict)) return 2;
    if (isPreferenceRegression(verdict)) return 3;
    if (verdictState(verdict) === STATE.NO_CHANGE) return 4;
    return 5;
  };
  const detailBlocks = candidates
    .map((verdict) => {
      const errorCounts = new Map();
      for (const error of verdict.errors ?? []) {
        const code = error.code ?? "unknown_comparison_error";
        errorCounts.set(code, (errorCounts.get(code) ?? 0) + 1);
      }
      const scenarioLines = scenarioTable(verdict, !isFull);
      const evidenceLines = representativeEvidence(verdict);
      const block = [
        `<details><summary>${resultLabel(verdict)} — ${html(verdict.skillName)} (${html(verdict.model)})</summary>`,
        "",
        `**Why:** ${html(verdict.reason ?? "No adapter reason was supplied.")}`,
        "",
        `**Next action:** ${html(nextAction(verdict))}`,
        "",
        `**State:** <code>${html(verdictState(verdict))}</code>${verdict.stateReason?.code ? ` (<code>${html(verdict.stateReason.code)}</code>)` : ""}`,
        "",
        `**Gate evidence:** ${html(gateEvidence(verdict))}`,
        "",
        ...(warningParts(verdict).length > 0
          ? [`**Warnings:** ${html(warningCell(verdict))}`, ""]
          : []),
        ...(verdict.overfittingResult?.severity
          ? [
              `**Overfit:** ${html(verdict.overfittingResult.severity)}`
              + `${typeof verdict.overfittingResult.score === "number"
                ? ` (score ${verdict.overfittingResult.score.toFixed(2)})`
                : ""}`,
              "",
            ]
          : []),
        ...(errorCounts.size > 0
          ? [
              `**Comparison errors:** ${[...errorCounts.entries()]
                .map(([code, count]) => `<code>${html(code)}</code>=${count}`)
                .join(", ")}`,
              "",
            ]
          : []),
        ...((verdict.recoveredErrors?.length ?? 0) > 0
          ? [
              `**Retry recovery:** ${countNoun(verdict.recoveredErrors.length, "errored judgment slot")} recovered; successful first-attempt judgments stayed fixed.`,
              "",
            ]
          : []),
        ...((verdict.comparisonTrialEvidence?.count ?? 0) > 0
          ? [
              `**Repeated-run reliability (not used by the gate):** ${countNoun(verdict.comparisonTrialEvidence.count, "paired run")} `
              + `(${verdict.comparisonTrialEvidence.wins}W/`
              + `${verdict.comparisonTrialEvidence.ties}T/`
              + `${verdict.comparisonTrialEvidence.losses}L).`,
              "",
            ]
          : []),
        ...scenarioLines,
        ...(scenarioLines.length > 0 ? [""] : []),
        ...evidenceLines,
        ...(evidenceLines.length > 0 ? [""] : []),
        "</details>",
      ];
      return { verdict, block, len: block.join("\n").length + 1 };
    })
    .sort((a, b) => rank(a.verdict) - rank(b.verdict));

  let used = lines.join("\n").length;
  let omittedForBudget = 0;
  for (const detail of detailBlocks) {
    if (used + detail.len > COMMENT_BUDGET) {
      omittedForBudget++;
      continue;
    }
    lines.push(...detail.block);
    used += detail.len;
  }

  if (!isFull) {
    const routinePasses = verdicts.length - candidates.length;
    if (routinePasses > 0) {
      lines.push("");
      lines.push(
        `_Routine passing details for ${countNoun(routinePasses, "result")} are in Full Results._`,
      );
    }
  }
  if (omittedForBudget > 0) {
    lines.push("");
    lines.push(
      `_Details for ${countNoun(omittedForBudget, "result")} were omitted to keep this comment under GitHub's limit. Open the workflow summary or Full Results for the complete breakdown._`,
    );
  }
}
lines.push("");

const markdown = lines.join("\n");
if (opts.output) {
  writeFileSync(opts.output, markdown);
  console.error(
    `Wrote ${opts.format} summary (${countNoun(verdicts.length, "model/target result")}) to ${opts.output}`,
  );
} else {
  process.stdout.write(`${markdown}\n`);
}
