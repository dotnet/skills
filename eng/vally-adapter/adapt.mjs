#!/usr/bin/env node

/**
 * vally-adapter — turn a `vally experiment run` output into per-skill verdicts
 * using `vally compare` as the scoring engine.
 *
 * Pipeline:
 *   1. Read the experiment run's per-variant results.jsonl (baseline + skilled,
 *      plus the whole-plugin variant when present).
 *   2. Split all variants by `experiment.evalFile` — the unambiguous per-skill
 *      provenance. (Stimulus names are NOT globally unique, so we must isolate
 *      by eval file, never by name.)
 *   3. For each eval, run `vally compare` in two-run mode over that eval's
 *      baseline vs skilled slices. Comparison is a head-to-head, position-swap
 *      debiased judgment — the correct signal for "did the skill help?", rather
 *      than differencing two independently-graded absolute scores. This drives
 *      the PR gate/comment: a skill passes only on a credible *net win* (more
 *      wins than losses by an exact one-sided sign test at 5%) over at least
 *      MIN_CREDIBLE_STIMULI preference-eligible distinct stimulus votes.
 *      Explicit dormancy stimuli remain activation-contract and diagnostic
 *      evidence but do not enter preference inference. Repeated runs measure
 *      within-stimulus reliability and do not increase that sample.
 *   4. Emit a per-skill results.json that is a SUPERSET carrying BOTH:
 *        - the compare-based preference verdict (for gating + PR comment), and
 *        - absolute per-role dashboard fields (baseline / skilledIsolated /
 *          skilledPlugin quality, metrics, activation, timeout) derived from the
 *          raw gradeResult.score + trajectory.metrics of each variant, keyed by
 *          stimulus — the schema eng/dashboard/generate-benchmark-data.ps1 and
 *          build-replay-sessions.ps1 consume.
 *
 * Usage:
 *   node adapt.mjs --experiment-dir <run-dir> [--output-root <dir>] \
 *     [--vally "<cmd>"] [--judge-model <model>] [--model <model>]
 */

import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

// True only when this file is the entry point (node adapt.mjs ...), false when
// imported as a module (e.g. from a test). Gates arg-driven exits and main().
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

// Parse the process's argv only when this file IS the process. Importing a
// module must never make it interpret its importer's command line: consolidate.mjs
// reuses `trialDirection` from here, and with an unconditional parse its own
// `--format` flag made this `strict: true` call throw at import time. Passing
// `args: []` still applies every declared default, so `opts` is well-formed
// either way.
const { values: opts } = parseArgs({
  args: isMain ? process.argv.slice(2) : [],
  options: {
    "experiment-dir": { type: "string" },
    "output-root": { type: "string", default: "eval-results" },
    "baseline-variant": { type: "string", default: "baseline" },
    "skilled-variant": { type: "string", default: "skilled" },
    // The whole-plugin variant. Loaded only if <run-dir>/<name>/results.jsonl
    // exists, so runs without a plugin variant (e.g. local single-skill
    // iteration) still produce baseline + skilled results.
    "plugin-variant": { type: "string", default: "plugin" },
    // The vally CLI invocation used to run `compare` (may be multi-token, e.g.
    // "npx @microsoft/vally-cli" or "node /path/to/dist/index.js").
    vally: { type: "string", default: "npx @microsoft/vally-cli" },
    model: { type: "string", default: "claude-opus-4.6" },
    "judge-model": { type: "string", default: "claude-opus-4.6" },
    // Repository root used to resolve each eval's relative path so the adapter
    // can read `expect_activation` annotations. Defaults to the current working
    // directory, which is the repo root during a CI experiment run.
    "repo-root": { type: "string", default: "." },
    // Optional JSON file (array of {plugin, skill, overfittingResult}) produced
    // by `skill-validator overfitting`. When provided, each verdict is annotated
    // with its matching overfittingResult (keyed by `${plugin}/${skill}`).
    overfitting: { type: "string" },
    // Optional newline-delimited or JSON-array manifest of eval files selected by
    // the workflow before execution. When supplied, every listed eval receives a
    // results.json, including an explicit invalid verdict if a variant or compare
    // result is missing.
    "expected-evals": { type: "string" },
    "replay-activation-contract": { type: "string" },
    // Optional JSON manifest from eng/evaluation-tools/runtime-identity.mjs
    // (toolchain versions + per-model tool-schema identity). Recorded on every
    // verdict as executionContext; absent => toolchain/toolSchemas are null.
    "execution-context": { type: "string" },
    // Directories searched for Vally native session logs (metadata.json +
    // events.jsonl). The experiment dir is always searched; repeat to add
    // executor-retry output roots.
    "session-log-root": { type: "string", multiple: true },
    // Requested reasoning effort / context tier, recorded as the intended
    // configuration next to what the runtime actually reported.
    "reasoning-effort": { type: "string" },
    "context-tier": { type: "string" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});

if (isMain && (opts.help || !opts["experiment-dir"])) {
  console.log(`Usage:
  node adapt.mjs --experiment-dir <run-dir> [--output-root <dir>] [options]

Splits a 'vally experiment run' output by eval file, runs 'vally compare' per
eval (baseline vs skilled), and writes the per-skill results.json each verdict.

Options:
  --experiment-dir <dir>    Timestamped 'vally experiment run' output directory
                            (contains <variant>/results.jsonl).
  --output-root <dir>       Root for per-eval results.json (written to
                            <root>/<plugin>/<skill>/results.json). Default: eval-results
  --baseline-variant <name> Variant treated as the skill-free control (default: baseline)
  --skilled-variant <name>  Variant treated as the skilled run (default: skilled)
  --plugin-variant <name>   Whole-plugin variant, if present (default: plugin)
  --vally "<cmd>"           vally CLI invocation for 'compare'
                            (default: "npx @microsoft/vally-cli")
  --judge-model <model>     Comparison judge model (default: claude-opus-4.6)
  --model <model>           Agent model, recorded on the verdict (default: claude-opus-4.6)
  --overfitting <file>      Optional JSON file from 'skill-validator overfitting'
                            (array of {plugin, skill, overfittingResult}). Merged
                            onto each verdict as verdict.overfittingResult.
  --expected-evals <file>   Optional newline-delimited or JSON-array manifest of
                            eval files that must each produce an explicit verdict.
  --replay-activation-contract <file>
                            Replay only: saved eval-file/scenario activation expectations.
  --execution-context <file> Optional runtime-identity manifest (toolchain and
                            tool-schema identity) recorded on every verdict.
  --session-log-root <dir>  Extra directory to search for native session logs
                            (repeatable; the experiment dir is always searched).
  --reasoning-effort <e>    Requested reasoning effort, recorded on every verdict.
  --context-tier <tier>     Requested context tier, recorded on every verdict.
  --help                    Show this help`);
  process.exit(opts.help ? 0 : 1);
}

// Credibility threshold: a skill "passes" only on a credible *net win* over the
// baseline — more wins than losses, by an exact one-sided sign test at 5%.
//
// Two properties matter here, and the gate had neither before.
//
// 1. It must not read magnitude. Compare scores each trial on a five-point
//    ordinal scale ({-1, -0.4, 0, +0.4, +1}), and putting a Student-t interval
//    over those numbers makes it read the 0.4 -> 1.0 step as *variance*, so a
//    skill is punished for winning more decisively. With four wins and three
//    ties over seven trials:
//
//      every win "slightly-better"  -> mean +0.229, ciLow +0.031  PASS
//      one win   "much-better"      -> mean +0.314, ciLow -0.021  FAIL
//
//    Same record, better outcome, reversed verdict. That is the mechanism
//    behind the A/A instability in dotnet/skills#952, where two runs on
//    byte-identical inputs flipped 3 of 11 verdicts. Scoring win/tie/loss
//    removes it at the source, and makes the verdict a deterministic function
//    of the record: identical W/L, identical result, every time.
//
// 2. It must be calibrated. A t-interval over win/tie/loss still is not: at
//    these sample sizes it is anticonservative in every case where it disagrees
//    with the exact test, never conservative. It passes 4W/0T/0L (p = 0.0625),
//    4W/3T/0L (p = 0.0625) and 6W/0T/1L (p = 0.0625) — all short of 5%. The
//    exact binomial tail over the discordant (non-tie) trials has no such gap.
//
// Ties are not discarded silently: they cannot support a win, so they hold the
// discordant count down and a tie-heavy record simply fails to reach 5%.
const SIGN_TEST_ALPHA = 0.05;

// Statistical significance alone can approve a negligible effect when ties
// dominate: 5W/95T/0L has p=0.031 but improves only 5% of tested stimuli. Keep
// the effect-size floor magnitude-free so stronger judge adjectives cannot
// reintroduce the variance reversal fixed in dotnet/skills#952.
const MIN_PRACTICAL_NET_WIN = 0.2;

// Minimum distinct stimulus votes behind a verdict. This is not a chosen
// constant: the sign test cannot reach 5% on fewer than five discordant votes
// (0.5^4 = 0.0625 > 0.05 >= 0.031 = 0.5^5), and discordant stimulus votes can never
// exceed stimulus votes — so at four or fewer, no possible record produces a
// pass. Reporting those as "underpowered" rather than as a failure is what
// stops "won every trial, failed anyway" from being rediagnosed every run.
//
// It is an *eligibility* floor — the minimum evidence a verdict may rest on —
// not a guarantee of adequate power for a realistic effect, which needs
// considerably more. eng/eval-quality/check_eval_quality.py enforces the same
// number against eval specs before they are ever run.
const MIN_CREDIBLE_STIMULI = 5;

const VERDICT_STATES = Object.freeze({
  VALID_PASS: "VALID_PASS",
  VALID_REGRESSION: "VALID_REGRESSION",
  VALID_NO_CHANGE: "VALID_NO_CHANGE",
  INVALID_INCONCLUSIVE: "INVALID_INCONCLUSIVE",
});

function normalizeEvalFile(file) {
  return String(file ?? "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
}

function loadExpectedEvalFiles(file) {
  if (!file) return [];
  const text = readFileSync(resolve(file), "utf-8").trim();
  if (!text) return [];
  let values;
  if (text.startsWith("[")) {
    values = JSON.parse(text);
    if (!Array.isArray(values)) throw new Error("--expected-evals JSON must be an array");
  } else {
    values = text.split(/\r?\n/);
  }
  return [...new Set(values.map(normalizeEvalFile).filter(Boolean))].sort();
}

function loadReplayActivationContracts(file) {
  if (!file) return null;
  const contracts = JSON.parse(readFileSync(resolve(file), "utf-8"));
  if (!contracts || Array.isArray(contracts) || typeof contracts !== "object") {
    throw new Error("Replay activation contracts must be keyed by eval file");
  }
  for (const [evalFile, scenarios] of Object.entries(contracts)) {
    if (!evalFile || !scenarios || Array.isArray(scenarios) || typeof scenarios !== "object"
      || Object.keys(scenarios).length === 0
      || Object.entries(scenarios).some(([name, expected]) =>
        !name || typeof expected !== "boolean")) {
      throw new Error(`Invalid replay activation contract for ${evalFile}`);
    }
  }
  return contracts;
}

function replayNonActivationStimuli(contracts, evalFile) {
  return new Set(Object.entries(contracts[evalFile])
    .filter(([, expected]) => !expected).map(([name]) => name));
}

function assertReplayStimulusCoverage(contracts, evalFile, baseline, skilled, report, nonActivation) {
  const expectedNames = Object.keys(contracts[evalFile]).sort();
  const observedNames = [...new Set([
    ...baseline.map(stimulusOf), ...skilled.map(stimulusOf),
    ...(report.stimuli ?? []).map((stimulus) => stimulus.stimulusName),
    ...nonActivation,
  ])].sort();
  if (expectedNames.length !== observedNames.length
    || expectedNames.some((name, index) => name !== observedNames[index])) {
    throw new Error(`Replay stimulus coverage differs from saved contract for ${evalFile}`);
  }
}

// ---------------------------------------------------------------------------
// JSONL loading + provenance
// ---------------------------------------------------------------------------

function parseJsonl(content) {
  return content
    .trim()
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function loadJsonlFile(file) {
  return parseJsonl(readFileSync(resolve(file), "utf-8"));
}

// Load the optional overfitting results file (array of {plugin, skill,
// overfittingResult}) into a Map keyed by `${plugin}/${skill}`. Returns an
// empty Map when no file is given or the file does not exist, so the adapter's
// behavior is byte-identical to today when --overfitting is absent.
function loadOverfittingMap(file) {
  const map = new Map();
  if (!file || !existsSync(resolve(file))) return map;
  const entries = JSON.parse(readFileSync(resolve(file), "utf-8"));
  if (!Array.isArray(entries)) return map;
  for (const entry of entries) {
    if (entry && entry.plugin && entry.skill) {
      map.set(`${entry.plugin}/${entry.skill}`, entry.overfittingResult ?? null);
    }
  }
  return map;
}

// tests/<plugin>/<skill>/eval.yaml -> plugins/<plugin>/skills/<skill>
function evalIdentity(evalFile) {
  const dir = dirname(evalFile);
  const skill = basename(dir);
  const plugin = basename(dirname(dir));
  return { skill, plugin, skillPath: `plugins/${plugin}/skills/${skill}` };
}

// Read the set of stimulus names whose `tags.expect_activation` value is
// "false". Repository metadata lives in tags so Vally validates and preserves
// it without requiring a custom schema extension. This is a deliberately small,
// block-scalar-aware YAML scan rather than a full parser so the adapter keeps
// its zero-dependency contract (no `yaml` module is guaranteed on CI runners).
// Reading the spec is required because silently defaulting to expected
// activation can remove an explicit dormancy contract from the pass gate.
function readNonActivationStimuli(evalFile, repoRoot) {
  const path = resolve(repoRoot ?? ".", evalFile);
  let text;
  try {
    text = readFileSync(path, "utf-8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const readError = new Error(`cannot read eval spec ${evalFile} at ${path}: ${detail}`);
    readError.code = "eval_spec_unreadable";
    throw readError;
  }
  const lines = text.split(/\r?\n/);
  const indentOf = (l) => l.length - l.trimStart().length;
  const unquote = (v) => {
    const t = v.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  };
  const isFalsey = (v) => {
    const withoutComment = v.trim().replace(/\s+#.*$/, "");
    return /^(?:false|no|off)$/i.test(unquote(withoutComment));
  };
  const stripYamlComment = (value) => {
    let quote = null;
    let escaped = false;
    for (let index = 0; index < value.length; index++) {
      const char = value[index];
      if (quote === '"') {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = null;
      } else if (quote === "'") {
        if (char === "'" && value[index + 1] === "'") index++;
        else if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === "#" && (index === 0 || /\s/.test(value[index - 1]))) {
        return value.slice(0, index).trimEnd();
      }
    }
    return value;
  };
  const result = new Set();

  const flowMappingEntries = (value) => {
    const match = /^\{(.*)\}\s*(?:#.*)?$/.exec(value.trim());
    if (!match) return null;

    const entries = [];
    let start = 0;
    let quote = null;
    let escaped = false;
    let depth = 0;
    const content = match[1];
    for (let index = 0; index < content.length; index++) {
      const char = content[index];
      if (quote === '"') {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = null;
        continue;
      }
      if (quote === "'") {
        if (char === "'" && content[index + 1] === "'") index++;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
      } else if (char === "{" || char === "[") {
        depth++;
      } else if (char === "}" || char === "]") {
        depth--;
      } else if (char === "," && depth === 0) {
        entries.push(content.slice(start, index));
        start = index + 1;
      }
    }
    entries.push(content.slice(start));
    return entries;
  };

  // Advance to the line after the top-level `stimuli:` key.
  let i = 0;
  for (; i < lines.length; i++) {
    if (indentOf(lines[i]) === 0 && /^stimuli:\s*(#.*)?$/.test(lines[i])) {
      i++;
      break;
    }
  }

  let itemDashIndent = null; // indent of each stimulus item's leading dash
  let keyIndent = null; // column where an item's mapping keys begin
  let tagsIndent = null;
  let inTagsBlock = false;
  let curName = null;
  let curNonActivation = false;
  const flush = () => {
    if (curName != null && curNonActivation) result.add(curName);
    curName = null;
    curNonActivation = false;
  };
  const applyKey = (key, val) => {
    if (key === "name" && curName === null) curName = unquote(val);
    // Legacy direct metadata remains readable for old stored evals.
    else if (key === "expect_activation") curNonActivation = isFalsey(val);
  };
  const applyTagKey = (key, val) => {
    if (key === "expect_activation") curNonActivation = isFalsey(val);
  };
  const applyTags = (value) => {
    const entries = flowMappingEntries(value);
    if (!entries) return false;
    for (const entry of entries) {
      const kv = /^\s*([A-Za-z0-9_]+):\s?(.*?)\s*$/.exec(entry);
      if (kv) applyTagKey(kv[1], kv[2]);
    }
    return true;
  };
  const applyTagsValue = (value) => {
    if (!value.trimStart().startsWith("{")) return applyTags(value);

    let completeValue = stripYamlComment(value);
    while (!applyTags(completeValue)) {
      const nextLine = lines[i + 1];
      if (nextLine === undefined || indentOf(nextLine) <= keyIndent) {
        throw new Error(`cannot parse tags flow mapping in eval spec ${evalFile}`);
      }
      i++;
      completeValue += ` ${stripYamlComment(nextLine.trim())}`;
    }
    return true;
  };
  // Skip a block scalar's body: every following line that is blank or indented
  // deeper than the owning key, so prompt text can't be misread as keys.
  const skipBlockScalar = (val) => {
    if (!/^[|>]/.test(val.trim())) return;
    while (i + 1 < lines.length && (lines[i + 1].trim() === "" || indentOf(lines[i + 1]) > keyIndent)) {
      i++;
    }
  };

  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const ind = indentOf(line);
    const dash = /^(\s*)-\s+(\S.*)$/.exec(line);
    if (dash && (itemDashIndent === null || ind === itemDashIndent)) {
      flush();
      itemDashIndent = ind;
      const rest = dash[2];
      keyIndent = line.length - rest.length;
      tagsIndent = null;
      inTagsBlock = false;
      const flowEntries = flowMappingEntries(rest);
      if (flowEntries) {
        for (const entry of flowEntries) {
          const kv = /^\s*([A-Za-z0-9_]+):\s?(.*?)\s*$/.exec(entry);
          if (kv?.[1] === "tags") applyTagsValue(kv[2]);
          else if (kv) applyKey(kv[1], kv[2]);
        }
      } else {
        const kv = /^([A-Za-z0-9_]+):\s?(.*)$/.exec(rest);
        if (kv) {
          if (kv[1] === "tags") {
            inTagsBlock = !applyTagsValue(kv[2]);
          } else {
            applyKey(kv[1], kv[2]);
          }
          skipBlockScalar(kv[2]);
        }
      }
      continue;
    }
    if (ind === 0) {
      flush();
      break;
    }

    // Only mapping keys at the item's key column belong to the stimulus itself;
    // deeper lines (grader entries, block-scalar bodies) are ignored.
    if (keyIndent !== null && ind === keyIndent) {
      const kv = /^([A-Za-z0-9_]+):\s?(.*)$/.exec(line.slice(keyIndent));
      if (kv) {
        inTagsBlock = kv[1] === "tags" && !applyTagsValue(kv[2]);
        tagsIndent = null;
        if (kv[1] !== "tags") applyKey(kv[1], kv[2]);
        skipBlockScalar(kv[2]);
      }
    } else if (inTagsBlock && keyIndent !== null && ind > keyIndent) {
      tagsIndent ??= ind;
      if (ind === tagsIndent) {
        const kv = /^([A-Za-z0-9_]+):\s?(.*)$/.exec(line.slice(tagsIndent));
        if (kv) applyTagKey(kv[1], kv[2]);
      }
    }
  }
  flush();
  return result;
}

function evalFileOf(record) {
  return normalizeEvalFile(record.experiment?.evalFile ?? record.evalFilePath ?? "");
}

function groupByEval(records) {
  const groups = new Map();
  for (const r of records) {
    const key = evalFileOf(r);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Absolute per-role dashboard extraction (per stimulus, per variant)
// ---------------------------------------------------------------------------

function stimulusOf(record) {
  return record.stimulus ?? record.gradeResult?.stimulusName ?? record.stimulusName ?? "";
}

function groupByStimulus(records) {
  const groups = new Map();
  for (const r of records) {
    const key = stimulusOf(r);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  return groups;
}

function mean(nums) {
  const xs = nums.filter((n) => typeof n === "number" && Number.isFinite(n));
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function skillNameFromActivationEvent(event) {
  if (
    event?.type !== "skill_activation"
    && event?.type !== "skill.invoked"
    && event?.type !== "skill.loaded"
    && event?.type !== "skill.activated"
  ) {
    return null;
  }
  return event?.data?.name ?? event?.data?.skillName ?? null;
}

function targetActivationCount(record, targetSkillName = null) {
  if (!targetSkillName) {
    return record.trajectory?.metrics?.skillActivationCount ?? 0;
  }

  const target = targetSkillName.toLowerCase();
  return (record.trajectory?.events ?? []).filter((event) =>
    skillNameFromActivationEvent(event)?.toLowerCase() === target
  ).length;
}

function continuedAfterSkillActivation(record, targetSkillName = null) {
  const events = record.trajectory?.events;
  if (!Array.isArray(events) || events.length === 0) return null;

  let activated = false;
  for (const event of events) {
    const activatedSkill = skillNameFromActivationEvent(event);
    if (
      activatedSkill
      && (!targetSkillName || activatedSkill.toLowerCase() === targetSkillName.toLowerCase())
    ) {
      activated = true;
      continue;
    }
    if (
      activated
      && (event?.type === "tool_call" || event?.type === "tool.execution_start")
    ) {
      const toolName = event?.data?.toolName ?? event?.data?.name;
      if (toolName && toolName !== "skill") return true;
    }
  }

  return activated ? false : null;
}

// First non-skill tool the agent called after the target skill was activated,
// or null when the trajectory has no ordered events or no such call.
function firstToolAfterSkillActivation(record, targetSkillName = null) {
  const events = record.trajectory?.events;
  if (!Array.isArray(events)) return null;
  let activated = false;
  for (const event of events) {
    const activatedSkill = skillNameFromActivationEvent(event);
    if (
      activatedSkill
      && (!targetSkillName || activatedSkill.toLowerCase() === targetSkillName.toLowerCase())
    ) {
      activated = true;
      continue;
    }
    if (activated && (event?.type === "tool_call" || event?.type === "tool.execution_start")) {
      const toolName = event?.data?.toolName ?? event?.data?.name;
      if (toolName && toolName !== "skill") return toolName;
    }
  }
  return null;
}

/**
 * Classify one run relative to the target skill:
 *   - "not_activated": the target skill never loaded.
 *   - "continued": a non-skill tool ran after activation.
 *   - "activation_only": the run completed with no work after loading a skill.
 *   - "unclassified": activated, but the evidence cannot separate the two.
 */
function postActivationOutcome(record, targetSkillName = null) {
  const activationCount = targetActivationCount(record, targetSkillName);
  if (activationCount <= 0) return "not_activated";

  const completed = record.trajectory?.endReason === "completed";
  const orderedContinuation = continuedAfterSkillActivation(record, targetSkillName);
  if (orderedContinuation === true) return "continued";
  if (orderedContinuation === false && completed) return "activation_only";

  const metrics = record.trajectory?.metrics;
  const toolCallCount = metrics?.toolCallCount;
  const skillToolCallCount = metrics?.toolCallBreakdown?.skill ?? activationCount;
  if (!Number.isFinite(toolCallCount) || !Number.isFinite(skillToolCallCount)) {
    return "unclassified";
  }
  if (
    orderedContinuation === null
    && toolCallCount === skillToolCallCount
    && toolCallCount > 0
    && completed
  ) {
    return "activation_only";
  }
  return "unclassified";
}

function postActivationFromRecords(records, targetSkillName = null) {
  const summary = {
    activatedRuns: 0,
    continuedRuns: 0,
    activationOnlyCompletions: 0,
    failedActivationOnlyCompletions: 0,
    unclassifiedRuns: 0,
    firstPostActivationTools: {},
  };

  for (const record of records ?? []) {
    const outcome = postActivationOutcome(record, targetSkillName);
    if (outcome === "not_activated") continue;

    summary.activatedRuns += 1;
    if (outcome === "continued") {
      summary.continuedRuns += 1;
      const firstTool = firstToolAfterSkillActivation(record, targetSkillName);
      if (firstTool) {
        summary.firstPostActivationTools[firstTool] =
          (summary.firstPostActivationTools[firstTool] ?? 0) + 1;
      }
    } else if (outcome === "activation_only") {
      summary.activationOnlyCompletions += 1;
      if (record.gradeResult?.passed === false) {
        summary.failedActivationOnlyCompletions += 1;
      }
    } else {
      summary.unclassifiedRuns += 1;
    }
  }

  return summary.activatedRuns > 0 ? summary : null;
}

// Tool names that write workspace files. Mirrors the file-mutation list in
// eng/skill-validator/src/Evaluate/AgentRunner.cs so both lanes agree on what
// counts as an edit.
const FILE_MUTATION_TOOLS = new Set([
  "edit",
  "create",
  "delete",
  "remove",
  "rename",
  "move",
  "write",
  "write_file",
  "append",
  "append_file",
  "apply_patch",
]);

function recordToolNames(record) {
  const breakdown = record.trajectory?.metrics?.toolCallBreakdown;
  if (breakdown && typeof breakdown === "object") {
    return Object.entries(breakdown)
      .filter(([, count]) => Number(count) > 0)
      .map(([name]) => name);
  }
  return [
    ...new Set(
      (record.trajectory?.events ?? [])
        .filter((event) => event?.type === "tool_call" || event?.type === "tool.execution_start")
        .map((event) => event?.data?.toolName ?? event?.data?.name)
        .filter(Boolean),
    ),
  ];
}

/**
 * Infer what kind of work a stimulus demands from its skill-free baseline runs.
 * An answer drawn from skill content is a legitimate outcome for advisory
 * prompts, but a stop after loading a skill is a continuation failure when the
 * task requires editing the workspace. The baseline arm has no skill, so its
 * tool use is an unbiased reference for what the prompt needs.
 *   - "implementation": at least half of the baseline runs edited files.
 *   - "inspection": otherwise, at least half used non-skill tools.
 *   - "answer": the baseline mostly answered without tools.
 *   - "unknown": no baseline runs to infer from.
 * Shell-only writes are not detected, so this undercounts implementation.
 */
function stimulusWorkKind(baselineRecords) {
  const records = baselineRecords ?? [];
  const baselineRuns = records.length;
  let baselineWriteRuns = 0;
  let baselineToolRuns = 0;
  for (const record of records) {
    const tools = recordToolNames(record);
    if (tools.some((tool) => FILE_MUTATION_TOOLS.has(tool))) baselineWriteRuns += 1;
    if (tools.some((tool) => tool !== "skill")) baselineToolRuns += 1;
  }
  const kind = baselineRuns === 0
    ? "unknown"
    : baselineWriteRuns * 2 >= baselineRuns
      ? "implementation"
      : baselineToolRuns * 2 >= baselineRuns
        ? "inspection"
        : "answer";
  return {
    kind,
    source: "baseline_tool_use",
    baselineRuns,
    baselineWriteRuns,
    baselineToolRuns,
  };
}

/**
 * Ungraded executor errors count as tool failures. For a failed grade
 * (gradeResult.passed === false), the first matching class wins:
 *   - routing: target activation disagreed with the scenario's expectation.
 *   - tool: the runtime reported errors, or the trajectory did not complete
 *     (timeout or simulation cap).
 *   - continuation: the run completed after only loading the target skill.
 *   - contentQuality: routing and execution were sound, yet the work failed.
 *   - unclassified: activated, but the trajectory cannot show what followed.
 */
function failureClassesFromRecords(records, targetSkillName = null, expectActivation = true) {
  const classes = {
    failedRuns: 0,
    routing: 0,
    tool: 0,
    continuation: 0,
    contentQuality: 0,
    unclassified: 0,
  };
  for (const record of records ?? []) {
    if (record.status === "error" && record.gradeResult?.passed == null) {
      classes.failedRuns += 1;
      classes.tool += 1;
      continue;
    }
    if (record.gradeResult?.passed !== false) continue;
    classes.failedRuns += 1;
    const outcome = postActivationOutcome(record, targetSkillName);
    const activated = outcome !== "not_activated";
    const endReason = record.trajectory?.endReason;
    const errorCount = record.trajectory?.metrics?.errorCount ?? 0;
    if (activated !== expectActivation) {
      classes.routing += 1;
    } else if (errorCount > 0 || (endReason && endReason !== "completed")) {
      classes.tool += 1;
    } else if (outcome === "activation_only") {
      classes.continuation += 1;
    } else if (outcome === "continued" || outcome === "not_activated") {
      classes.contentQuality += 1;
    } else {
      classes.unclassified += 1;
    }
  }
  return classes;
}

// Failure classes are attributed only for skill targets: agent targets do not
// route through skill activation, so routing/continuation would be meaningless.
function activationDiagnostics(role, records, targetSkillName, expectActivation, workKind, classifyFailures = true) {
  const postActivation = role?.postActivation ?? null;
  const diagnostics = {
    activated: Boolean(role?.activated),
    ...(postActivation ?? {}),
  };
  if (classifyFailures) {
    diagnostics.failureClasses = failureClassesFromRecords(records, targetSkillName, expectActivation);
  }
  if (postActivation && classifyFailures) {
    diagnostics.implementationActivationOnlyFailures = workKind?.kind === "implementation"
      ? diagnostics.failureClasses.continuation
      : 0;
  } else if (postActivation) {
    diagnostics.implementationActivationOnlyFailures = 0;
  }
  return diagnostics;
}

function sumFailureClasses(scenarios, field) {
  const total = {
    failedRuns: 0,
    routing: 0,
    tool: 0,
    continuation: 0,
    contentQuality: 0,
    unclassified: 0,
    implementationActivationOnlyFailures: 0,
  };
  let observed = false;
  for (const scenario of scenarios) {
    const diagnostics = scenario?.[field];
    if (!diagnostics?.failureClasses) continue;
    observed = true;
    for (const key of Object.keys(diagnostics.failureClasses)) {
      total[key] += diagnostics.failureClasses[key] ?? 0;
    }
    total.implementationActivationOnlyFailures +=
      diagnostics.implementationActivationOnlyFailures ?? 0;
  }
  return observed ? total : null;
}

/**
 * Collapse one variant's records for a single stimulus into the absolute-role
 * shape the dashboard consumes: quality (0-5 overallScore), efficiency metrics
 * (wall time + token usage), activation, and timeout. With runs:1 there is one
 * record; multiple runs are averaged (activation/timeout are OR'd).
 */
function roleFromRecords(records, targetSkillName = null) {
  if (!records || records.length === 0) return null;

  const overallScore = (() => {
    const m = mean(records.map((r) => r.gradeResult?.score));
    return m === null ? null : m * 5; // vally grade is 0-1; dashboard expects 0-5
  })();

  const withMetrics = records.filter((r) => r.trajectory?.metrics);
  let metrics = null;
  if (withMetrics.length) {
    const tu = (r) => r.trajectory.metrics.tokenUsage ?? {};
    const totalOf = (r) => {
      const t = tu(r);
      return t.totalTokens ?? (t.inputTokens ?? 0) + (t.outputTokens ?? 0);
    };
    metrics = {
      wallTimeMs: mean(withMetrics.map((r) => r.trajectory.metrics.wallTimeMs)) ?? 0,
      tokenEstimate: mean(withMetrics.map(totalOf)) ?? 0,
      inputTokens: mean(withMetrics.map((r) => tu(r).inputTokens)) ?? 0,
      outputTokens: mean(withMetrics.map((r) => tu(r).outputTokens)) ?? 0,
      cacheReadTokens: mean(withMetrics.map((r) => tu(r).cacheReadTokens)) ?? 0,
      cacheWriteTokens: mean(withMetrics.map((r) => tu(r).cacheWriteTokens)) ?? 0,
    };
  }

  const activated = records.some((record) =>
    targetActivationCount(record, targetSkillName) > 0
  );
  const timedOut = records.some((r) => r.trajectory?.endReason === "agent_timeout");

  return {
    overallScore,
    activated,
    timedOut,
    metrics,
    postActivation: postActivationFromRecords(records, targetSkillName),
  };
}

// Dashboard role object: { judgeResult: { overallScore }, metrics }.
function roleToDashboard(role) {
  if (!role) return null;
  return {
    judgeResult: { overallScore: role.overallScore },
    metrics: role.metrics,
    timedOut: role.timedOut,
  };
}

// ---------------------------------------------------------------------------
// Warnings (GitHub annotation in CI, plain stderr locally)
// ---------------------------------------------------------------------------

function warn(msg) {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::warning::${msg}`);
  else console.warn(`⚠ ${msg}`);
}

// ---------------------------------------------------------------------------
// compare invocation
// ---------------------------------------------------------------------------

/**
 * Split a CLI invocation into its binary plus fixed prefix args.
 *
 * The invocation may legitimately be multi-token ("npx @microsoft/vally-cli"),
 * so it can't be passed through as a single argv entry. Quoted segments are
 * kept together: plain whitespace splitting silently mangles any path
 * containing a space, e.g. Windows' "C:\\Program Files\\nodejs\\node.exe".
 */
function splitVallyCommand(cmd) {
  const tokens = [];
  let current = "";
  let quote = null;
  let inToken = false;
  for (const ch of cmd.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  // An unterminated quote means the input was never shell-quoted in the first
  // place — most likely a bare apostrophe in a path ("/home/o'brien/vally.mjs").
  // Consuming it would drop the character and swallow the following whitespace
  // into one mangled argv entry, so fall back to the original whitespace split,
  // which passes such input through verbatim.
  if (quote !== null) {
    const parts = cmd.trim().split(/\s+/);
    return { bin: parts[0], prefix: parts.slice(1) };
  }
  return { bin: tokens[0] ?? "", prefix: tokens.slice(1) };
}

// ---------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------

function logFactorial(n) {
  let acc = 0;
  for (let i = 2; i <= n; i++) acc += Math.log(i);
  return acc;
}

function logChoose(n, k) {
  return logFactorial(n) - logFactorial(k) - logFactorial(n - k);
}

/**
 * One-sided exact binomial tail: P(X >= wins | n = wins + losses, p = 0.5).
 *
 * The sign test conditions on the discordant (non-tie) trials, which is what
 * makes it exact — there is no distributional assumption to violate at n = 6.
 * Computed in log space so the binomial coefficient can't overflow if trial
 * counts ever grow.
 */
function signTestPValue(wins, losses) {
  const n = wins + losses;
  if (n === 0) return 1;
  let tail = 0;
  for (let k = wins; k <= n; k++) tail += Math.exp(logChoose(n, k) + n * Math.log(0.5));
  return Math.min(1, tail);
}

/**
 * The direction of one comparison trial, as -1 / 0 / +1.
 *
 * `winner` is the judge's categorical verdict and is authoritative; `score` is
 * a magnitude derived from it. Reading the score's sign instead would let a
 * schema change or an absent score silently become a tie while the summary
 * still reports a win, so prefer the winner and fall back only when it's absent.
 */
function trialDirection(trial) {
  const winner = trial.winner;
  if (winner === "treatment") return 1;
  if (winner === "baseline") return -1;
  if (winner === "tie") return 0;
  const score = trial.score;
  return typeof score === "number" ? Math.sign(score) : 0;
}

function classifyNoChangeEvidence({
  wins,
  ties,
  losses,
  discordant,
  minCredibleStimuli = MIN_CREDIBLE_STIMULI,
  reasonCode,
}) {
  if (reasonCode === "practical_effect_below_floor") {
    return wins > losses ? "positive_sparse" : losses > wins ? "negative_sparse" : "mixed";
  }
  if (reasonCode !== "no_credible_preference_change") return null;
  if (wins === 0 && losses === 0 && ties > 0) return "all_ties";
  if (wins === losses && wins > 0) return "mixed";
  if (wins > losses) {
    return discordant < minCredibleStimuli ? "positive_tie_limited" : "positive_unproven";
  }
  if (losses > wins) {
    return discordant < minCredibleStimuli ? "negative_tie_limited" : "negative_unproven";
  }
  return null;
}

function classifyComparisonError(evidence) {
  const text = String(evidence ?? "");
  if (/session\.idle|waiting for session\.idle/i.test(text)) {
    return {
      phase: "comparison_judge",
      kind: "transient",
      code: "judge_session_idle_timeout",
      message: text,
    };
  }
  if (/organization.{0,80}disabled|disabled.{0,80}organization/i.test(text)) {
    return {
      phase: "comparison_judge",
      kind: "permanent",
      code: "judge_organization_disabled",
      message: text,
    };
  }
  // Credential rejection is not a transient judge stall. The slice retry still
  // reruns it once, but the targeted pass must not multiply calls against it.
  if (/authorization error|credentials.{0,40}(?:expired|invalid)|\bunauthorized\b/i.test(text)) {
    return {
      phase: "comparison_judge",
      kind: "permanent",
      code: "judge_authorization_failed",
      message: text,
    };
  }
  if (/\b429\b|rate.?limit|throttl/i.test(text)) {
    return {
      phase: "comparison_judge",
      kind: "transient",
      code: "judge_rate_limited",
      message: text,
    };
  }
  if (/\b5\d\d\b|service unavailable|internal server error/i.test(text)) {
    return {
      phase: "comparison_judge",
      kind: "transient",
      code: "judge_service_error",
      message: text,
    };
  }
  return {
    phase: "comparison_judge",
    kind: "unknown",
    code: "comparison_judge_error",
    message: text || "Comparison judge failed without error evidence",
  };
}

function comparisonTrialKey(stimulusName, trial) {
  const trialIndex = trial?.trialIndex;
  if (!stimulusName || !Number.isInteger(trialIndex) || trialIndex < 0) return null;
  return JSON.stringify([stimulusName, trialIndex]);
}

function comparisonTrialIdentityErrors(report) {
  const seen = new Set();
  const duplicates = new Set();
  const errors = [];
  for (const stimulus of report.stimuli ?? []) {
    for (const trial of stimulus.trials ?? []) {
      const key = comparisonTrialKey(stimulus.stimulusName, trial);
      if (key === null) {
        errors.push({
          phase: "comparison_pairing",
          kind: "permanent",
          code: "comparison_trial_identity_missing",
          message: "Comparison trial is missing trialIndex",
          stimulusName: stimulus.stimulusName,
          trialIndex: null,
        });
      } else if (seen.has(key) && !duplicates.has(key)) {
        duplicates.add(key);
        errors.push({
          phase: "comparison_pairing",
          kind: "permanent",
          code: "comparison_trial_identity_duplicate",
          message: "Comparison report contains a duplicate (stimulusName, trialIndex) slot",
          stimulusName: stimulus.stimulusName,
          trialIndex: trial.trialIndex,
        });
      } else {
        seen.add(key);
      }
    }
  }
  return errors;
}

function comparisonTrialKeyCounts(report) {
  const counts = new Map();
  for (const stimulus of report.stimuli ?? []) {
    for (const trial of stimulus.trials ?? []) {
      const key = comparisonTrialKey(stimulus.stimulusName, trial);
      if (key !== null) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function summarizeComparisonTrials(report, invalidateInterval = false) {
  const counted = [];
  let erroredCount = 0;
  for (const stimulus of report.stimuli ?? []) {
    const trials = stimulus.trials ?? [];
    const stimulusCounted = trials.filter((trial) => !trial.errored);
    erroredCount += trials.length - stimulusCounted.length;
    counted.push(...stimulusCounted);
    stimulus.meanScore = mean(stimulusCounted.map((trial) => trial.score)) ?? 0;
  }
  const wins = counted.filter((trial) => trialDirection(trial) > 0).length;
  const losses = counted.filter((trial) => trialDirection(trial) < 0).length;
  const ties = counted.length - wins - losses;
  report.summary = {
    ...(report.summary ?? {}),
    trialCount: counted.length,
    erroredCount,
    meanScore: mean(counted.map((trial) => trial.score)) ?? 0,
    wins,
    ties,
    losses,
    winRate: counted.length ? wins / counted.length : 0,
    ...(invalidateInterval
      ? { ciLow: null, ciHigh: null, mcnemar: null, metricDeltas: null }
      : {}),
  };
  return report;
}

/**
 * Merge a retry without replacing successful first-attempt judgments.
 *
 * Vally compares a full slice at a time, so a retry necessarily returns another
 * full report. Only errored first-attempt slots are eligible for replacement;
 * every successful first-attempt slot remains frozen.
 */
function mergeComparisonReports(primaryReport, retryReport) {
  const report = structuredClone(primaryReport);
  const primaryKeyCounts = comparisonTrialKeyCounts(primaryReport);
  const retryKeyCounts = comparisonTrialKeyCounts(retryReport);
  const retryTrials = new Map();
  for (const stimulus of retryReport?.stimuli ?? []) {
    for (const trial of stimulus.trials ?? []) {
      const key = comparisonTrialKey(stimulus.stimulusName, trial);
      if (key !== null && retryKeyCounts.get(key) === 1) retryTrials.set(key, trial);
    }
  }

  const recoveredErrors = [];
  const persistentErrors = [];
  let frozenSuccesses = 0;
  let retriedSlots = 0;
  for (const stimulus of report.stimuli ?? []) {
    stimulus.trials = (stimulus.trials ?? []).map((trial, index) => {
      if (!trial.errored) {
        frozenSuccesses++;
        return { ...trial, comparisonAttempt: trial.comparisonAttempt ?? 1 };
      }

      retriedSlots++;
      const error = classifyComparisonError(trial.evidence);
      const retryKey = comparisonTrialKey(stimulus.stimulusName, trial);
      const primaryIdentityIsUnique =
        retryKey !== null && primaryKeyCounts.get(retryKey) === 1;
      const retry = primaryIdentityIsUnique ? retryTrials.get(retryKey) : undefined;
      if (retry && !retry.errored) {
        recoveredErrors.push({
          stimulusName: stimulus.stimulusName,
          trialIndex: trial.trialIndex ?? index,
          attempts: 2,
          ...error,
        });
        return {
          ...retry,
          comparisonAttempt: 2,
          recoveredFrom: error,
        };
      }

      const retryError = !primaryIdentityIsUnique
        ? {
            phase: "comparison_pairing",
            kind: "permanent",
            code:
              retryKey === null
                ? "comparison_trial_identity_missing"
                : "comparison_trial_identity_duplicate",
            message:
              retryKey === null
                ? "Original comparison trial is missing trialIndex"
                : "Original comparison report contains a duplicate trial slot",
          }
        : retryKey !== null && (retryKeyCounts.get(retryKey) ?? 0) > 1
          ? {
              phase: "comparison_pairing",
              kind: "permanent",
              code: "retry_result_ambiguous",
              message: "Comparison retry returned a duplicate trial slot",
            }
          : retry?.errored
            ? classifyComparisonError(retry.evidence)
            : {
                phase: "comparison_judge",
                kind: "unknown",
                code: "retry_result_missing",
                message: "Comparison retry did not return the planned trial slot",
              };
      persistentErrors.push({
        stimulusName: stimulus.stimulusName,
        trialIndex: trial.trialIndex ?? index,
        attempts: 2,
        attemptHistory: [
          { attempt: 1, ...error },
          { attempt: 2, ...retryError },
        ],
      });
      return {
        ...trial,
        comparisonAttempt: 2,
        retryError,
      };
    });
  }

  report.retrySummary = {
    attempts: 2,
    retriedSlots,
    recoveredSlots: recoveredErrors.length,
    frozenSuccesses,
    recoveredErrors,
    persistentErrors,
  };
  // Retry-only unmatched records are ignored because no successful first-attempt
  // slot can be invalidated by a retry. An original errored slot that the retry
  // cannot match remains errored through `retry_result_missing`.
  report.unmatchedBaseline = [...new Set(primaryReport.unmatchedBaseline ?? [])];
  report.unmatchedTreatment = [...new Set(primaryReport.unmatchedTreatment ?? [])];
  return summarizeComparisonTrials(report, recoveredErrors.length > 0);
}

/**
 * A comparison retry judges the whole slice again, so one unlucky judge session
 * can time out twice in a row and strand an otherwise-complete measurement. The
 * targeted pass below re-judges only the individual slots that are still errored
 * for a transient reason, which is both cheaper and far less likely to repeat
 * the stall. Keep it small: more than a handful of stranded slots is a systemic
 * judge outage, not bad luck, and must stay measurement-invalid.
 */
const MAX_TARGETED_COMPARISON_SLOTS = 3;

/** Trial index encoded in a Vally executor shardKey (`...::trial-<n>`). */
function recordTrialIndex(record) {
  const match = /::trial-(\d+)$/.exec(String(record?.shardKey ?? ""));
  return match ? Number(match[1]) : null;
}

/**
 * The completed executor trajectories behind one comparison slot.
 *
 * Uses the same canonical stimulus accessor as the rest of the adapter, so a
 * record that carries its stimulus under `gradeResult.stimulusName` or
 * `stimulusName` is matched exactly as it is everywhere else.
 */
function recordsForComparisonSlot(records, stimulusName, trialIndex) {
  return (records ?? []).filter(
    (record) =>
      // `stimulusOf` dereferences the record directly, so guard it here: a
      // truncated or partly written trajectory file can yield a null entry, and
      // a throw would take down the whole recovery pass.
      record != null &&
      stimulusOf(record) === stimulusName &&
      recordTrialIndex(record) === trialIndex,
  );
}

function isCompleteExecutorRecord(record) {
  return (
    record?.type === "trial-result" &&
    record.status === "success" &&
    record.trajectory != null
  );
}

function trialIndexEvidenceForStimulus(records, stimulusName, expectedVariant) {
  const indices = new Set();
  const counts = new Map();
  let invalidCount = 0;
  const variantMismatches = [];
  for (const record of records ?? []) {
    if (record == null || stimulusOf(record) !== stimulusName) continue;
    const trialIndex = recordTrialIndex(record);
    if (record.variant != null && record.variant !== expectedVariant) {
      variantMismatches.push({
        trialIndex: Number.isInteger(trialIndex) ? trialIndex : null,
        variant: record.variant,
      });
    }
    if (!Number.isInteger(trialIndex) || trialIndex < 0) {
      invalidCount++;
    } else {
      indices.add(trialIndex);
      counts.set(trialIndex, (counts.get(trialIndex) ?? 0) + 1);
    }
  }
  const duplicateIndices = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([trialIndex]) => trialIndex);
  return { indices, invalidCount, duplicateIndices, variantMismatches };
}

function sameIntegerSet(left, right) {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

function targetedSlotIdentityErrors(
  report,
  baselineRecords,
  skilledRecords,
  baselineVariant = "baseline",
  skilledVariant = "skilled",
) {
  const errors = new Map();
  for (const stimulus of report?.stimuli ?? []) {
    const stimulusName = stimulus?.stimulusName;
    if (!stimulusName) continue;
    const comparisonIndices = new Set(
      (stimulus.trials ?? [])
        .map((trial) => trial?.trialIndex)
        .filter((trialIndex) => Number.isInteger(trialIndex) && trialIndex >= 0),
    );
    const baselineEvidence = trialIndexEvidenceForStimulus(
      baselineRecords,
      stimulusName,
      baselineVariant,
    );
    const skilledEvidence = trialIndexEvidenceForStimulus(
      skilledRecords,
      stimulusName,
      skilledVariant,
    );
    const baselineIndices = baselineEvidence.indices;
    const skilledIndices = skilledEvidence.indices;
    if (
      baselineEvidence.variantMismatches.length > 0 ||
      skilledEvidence.variantMismatches.length > 0
    ) {
      const describe = (mismatches) =>
        mismatches
          .map(
            ({ trialIndex, variant }) =>
              `trial ${trialIndex ?? "<invalid>"}=${JSON.stringify(variant)}`,
          )
          .join(", ");
      errors.set(stimulusName, {
        phase: "comparison_pairing",
        kind: "permanent",
        code: "targeted_slot_variant_mismatch",
        message:
          `Executor source-file variant mismatch for "${stimulusName}": ` +
          `baseline expected ${JSON.stringify(baselineVariant)} ` +
          `[${describe(baselineEvidence.variantMismatches)}], ` +
          `skilled expected ${JSON.stringify(skilledVariant)} ` +
          `[${describe(skilledEvidence.variantMismatches)}]`,
      });
      continue;
    }
    if (
      baselineEvidence.invalidCount > 0 ||
      skilledEvidence.invalidCount > 0 ||
      baselineEvidence.duplicateIndices.length > 0 ||
      skilledEvidence.duplicateIndices.length > 0 ||
      !sameIntegerSet(comparisonIndices, baselineIndices) ||
      !sameIntegerSet(comparisonIndices, skilledIndices)
    ) {
      const values = (set) => `[${[...set].sort((a, b) => a - b).join(", ")}]`;
      errors.set(stimulusName, {
        phase: "comparison_pairing",
        kind: "permanent",
        code: "targeted_slot_trial_identity_mismatch",
        message:
          `Comparison/executor trial identity mismatch for "${stimulusName}": ` +
          `comparison=${values(comparisonIndices)}, ` +
          `baseline=${values(baselineIndices)} (${baselineEvidence.invalidCount} invalid, ` +
          `${baselineEvidence.duplicateIndices.length} duplicate), ` +
          `skilled=${values(skilledIndices)} (${skilledEvidence.invalidCount} invalid, ` +
          `${skilledEvidence.duplicateIndices.length} duplicate)`,
      });
    }
  }
  return errors;
}

/**
 * Slots that are still errored after the slice-level retry and whose latest
 * failure is a transient judge fault (session.idle timeout, throttling, 5xx).
 *
 * Permanent and unclassifiable judge faults are never returned, and a trial that
 * produced a verdict — including a loss or a dormancy-contract failure — is not
 * errored at all, so it can never enter this list.
 */
function transientComparisonSlots(report) {
  const keyCounts = comparisonTrialKeyCounts(report);
  const slots = [];
  for (const stimulus of report?.stimuli ?? []) {
    for (const trial of stimulus.trials ?? []) {
      if (!trial.errored) continue;
      const key = comparisonTrialKey(stimulus.stimulusName, trial);
      if (key === null || keyCounts.get(key) !== 1) continue;
      const originalError = classifyComparisonError(trial.evidence);
      const finalError = trial.retryError ?? originalError;
      const coarseRetryCrashed =
        finalError.code === "comparison_retry_invocation_failed";
      if (finalError.kind !== "transient" && !(coarseRetryCrashed && originalError.kind === "transient")) {
        continue;
      }
      slots.push({
        key,
        stimulusName: stimulus.stimulusName,
        trialIndex: trial.trialIndex,
        error: finalError.kind === "transient" ? finalError : originalError,
        priorAttemptHistory:
          report.retrySummary?.persistentErrors?.find(
            (entry) =>
              entry.stimulusName === stimulus.stimulusName
              && entry.trialIndex === trial.trialIndex,
          )?.attemptHistory ?? [
            { attempt: 1, ...originalError },
            ...(trial.retryError ? [{ attempt: 2, ...trial.retryError }] : []),
          ],
      });
    }
  }
  return slots;
}

/**
 * Re-judge one comparison slot from its preserved executor trajectories.
 *
 * The narrowed slice holds exactly one baseline and one treatment trajectory, so
 * the retry report must describe exactly one trial for the planned stimulus. Any
 * other shape is ambiguous and leaves the original error in place.
 */
function recoverComparisonSlot(slot, config) {
  const baselineSlot = recordsForComparisonSlot(
    config.baselineRecords,
    slot.stimulusName,
    slot.trialIndex,
  );
  const skilledSlot = recordsForComparisonSlot(
    config.skilledRecords,
    slot.stimulusName,
    slot.trialIndex,
  );
  if (baselineSlot.length !== 1 || skilledSlot.length !== 1) {
    // Missing evidence and duplicate evidence are different faults: the first
    // means the slot has no preserved trajectory to re-judge, the second means
    // the slot does not identify a single trajectory. Both are fail-closed, but
    // they need different investigation, so they must not share one code.
    const missing = baselineSlot.length === 0 || skilledSlot.length === 0;
    return {
      ok: false,
      error: {
        phase: "comparison_pairing",
        kind: "permanent",
        code: missing
          ? "targeted_slot_trajectory_missing"
          : "targeted_slot_trajectory_ambiguous",
        message:
          `Expected exactly one preserved baseline and treatment trajectory for the slot, ` +
          `found ${baselineSlot.length} baseline and ${skilledSlot.length} treatment record(s)`,
      },
    };
  }
  if (
    !isCompleteExecutorRecord(baselineSlot[0]) ||
    !isCompleteExecutorRecord(skilledSlot[0])
  ) {
    const describe = (record) =>
      `type=${record?.type ?? "<missing>"} ` +
      `status=${record?.status ?? "<missing>"} ` +
      `trajectory=${record?.trajectory == null ? "missing" : "present"}`;
    return {
      ok: false,
      error: {
        phase: "comparison_pairing",
        kind: "permanent",
        code: "targeted_slot_trajectory_incomplete",
        message:
          `Expected successful complete executor trajectories, found ` +
          `baseline ${describe(baselineSlot[0])}; ` +
          `treatment ${describe(skilledSlot[0])}`,
      },
    };
  }

  const baselineVariant = config.baselineVariant ?? "baseline";
  const skilledVariant = config.skilledVariant ?? "skilled";
  const baselineRecordVariant = baselineSlot[0]?.variant;
  const skilledRecordVariant = skilledSlot[0]?.variant;
  if (
    (baselineRecordVariant != null && baselineRecordVariant !== baselineVariant)
    || (skilledRecordVariant != null && skilledRecordVariant !== skilledVariant)
  ) {
    return {
      ok: false,
      error: {
        phase: "comparison_pairing",
        kind: "permanent",
        code: "targeted_slot_variant_mismatch",
        message:
          `Expected preserved variants ${baselineVariant}/${skilledVariant}, found ` +
          `${baselineRecordVariant ?? "<source-file>"}/${skilledRecordVariant ?? "<source-file>"}`,
      },
    };
  }

  const stem = `${config.filePrefix}__slot${config.slotOrdinal}`;
  const baselineSliceFile = join(config.workDir, `${stem}__baseline.jsonl`);
  const skilledSliceFile = join(config.workDir, `${stem}__skilled.jsonl`);
  const outFile = join(config.workDir, `${stem}__compare.jsonl`);
  writeFileSync(baselineSliceFile, `${JSON.stringify(baselineSlot[0])}\n`);
  writeFileSync(skilledSliceFile, `${JSON.stringify(skilledSlot[0])}\n`);

  let retryReport;
  try {
    retryReport = config.compare(baselineSliceFile, skilledSliceFile, outFile);
  } catch (err) {
    return {
      ok: false,
      error: {
        phase: "comparison_judge",
        kind: "unknown",
        code: "targeted_retry_invocation_failed",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }

  const allTrials = (retryReport?.stimuli ?? [])
    .flatMap((stimulus) => stimulus.trials ?? []);
  const trials = (retryReport?.stimuli ?? [])
    .filter((stimulus) => stimulus.stimulusName === slot.stimulusName)
    .flatMap((stimulus) => stimulus.trials ?? []);
  if (allTrials.length !== 1 || trials.length !== 1) {
    return {
      ok: false,
      error: {
        phase: "comparison_judge",
        kind: "unknown",
        code: "targeted_retry_result_ambiguous",
        message:
          `Targeted comparison retry returned ${allTrials.length} total trial(s), ` +
          `${trials.length} for the planned slot`,
      },
    };
  }
  if (trials[0].errored) {
    return { ok: false, error: classifyComparisonError(trials[0].evidence) };
  }
  const validWinner = new Set(["treatment", "baseline", "tie"]).has(
    trials[0].winner,
  );
  if (!validWinner && !Number.isFinite(trials[0].score)) {
    return {
      ok: false,
      error: {
        phase: "comparison_judge",
        kind: "permanent",
        code: "targeted_retry_result_invalid",
        message:
          "Targeted comparison retry returned a trial without a valid winner or numeric score",
      },
    };
  }
  return { ok: true, trial: trials[0] };
}

/**
 * Bounded recovery pass for transient comparison-judge faults.
 *
 * Re-judges each still-errored transient slot on its own, replaces only those
 * slots, and leaves every successful judgment frozen. Unresolved slots stay
 * errored so the measurement-validity gate keeps failing the leg.
 */
function recoverTransientComparisonSlots(primaryReport, config) {
  const compare = config.compare ?? runCompare;
  const maxSlots = config.maxSlots ?? MAX_TARGETED_COMPARISON_SLOTS;
  const slots = transientComparisonSlots(primaryReport);
  const identityErrors = targetedSlotIdentityErrors(
    primaryReport,
    config.baselineRecords,
    config.skilledRecords,
    config.baselineVariant ?? "baseline",
    config.skilledVariant ?? "skilled",
  );
  const targeted = {
    maxSlots,
    plannedSlotCount: slots.length,
    attemptedSlotCount: 0,
    recoveredSlotCount: 0,
    unresolvedSlotCount: 0,
    skippedReason: null,
    recoveredSlots: [],
    unresolvedSlots: [],
  };
  if (slots.length === 0) return primaryReport;
  if (slots.length > maxSlots) {
    targeted.unresolvedSlotCount = slots.length;
    targeted.skippedReason =
      `${slots.length} comparison slot(s) remain transiently errored, above the ` +
      `targeted recovery limit of ${maxSlots}; treating this as a systemic judge failure.`;
    warn(targeted.skippedReason);
    const skipped = structuredClone(primaryReport);
    skipped.retrySummary = { ...(skipped.retrySummary ?? {}), targetedRecovery: targeted };
    return skipped;
  }

  const recovered = new Map();
  for (const [index, slot] of slots.entries()) {
    warn(
      `Re-judging transient comparison slot "${slot.stimulusName}" trial ${slot.trialIndex} ` +
        `(${slot.error.code}) from preserved executor trajectories`,
    );
    targeted.attemptedSlotCount++;
    const identityError = identityErrors.get(slot.stimulusName);
    const outcome = identityError
      ? { ok: false, error: identityError }
      : recoverComparisonSlot(slot, {
          ...config,
          compare,
          slotOrdinal: index + 1,
        });
    if (outcome.ok) {
      recovered.set(slot.key, { slot, trial: outcome.trial });
      targeted.recoveredSlotCount++;
      targeted.recoveredSlots.push({
        stimulusName: slot.stimulusName,
        trialIndex: slot.trialIndex,
        recoveredFrom: slot.error,
      });
    } else {
      targeted.unresolvedSlotCount++;
      targeted.unresolvedSlots.push({
        stimulusName: slot.stimulusName,
        trialIndex: slot.trialIndex,
        attemptHistory: [
          ...slot.priorAttemptHistory,
          { attempt: 3, ...outcome.error },
        ],
      });
    }
  }

  if (recovered.size === 0) {
    const unchanged = structuredClone(primaryReport);
    unchanged.retrySummary = { ...(unchanged.retrySummary ?? {}), targetedRecovery: targeted };
    return unchanged;
  }

  const report = structuredClone(primaryReport);
  for (const stimulus of report.stimuli ?? []) {
    stimulus.trials = (stimulus.trials ?? []).map((trial) => {
      const key = comparisonTrialKey(stimulus.stimulusName, trial);
      const replacement = key === null ? undefined : recovered.get(key);
      if (!trial.errored || !replacement) return trial;
      return {
        ...replacement.trial,
        trialIndex: trial.trialIndex,
        comparisonAttempt: 3,
        targetedRecovery: true,
        recoveredFrom: replacement.slot.error,
      };
    });
  }

  const previous = report.retrySummary ?? {};
  const recoveredKeys = new Set(
    [...recovered.values()].map((entry) =>
      comparisonTrialKey(entry.slot.stimulusName, { trialIndex: entry.slot.trialIndex }),
    ),
  );
  report.retrySummary = {
    ...previous,
    attempts: 3,
    recoveredSlots: (previous.recoveredSlots ?? 0) + recovered.size,
    recoveredErrors: [
      ...(previous.recoveredErrors ?? []),
      ...[...recovered.values()].map((entry) => ({
        stimulusName: entry.slot.stimulusName,
        trialIndex: entry.slot.trialIndex,
        attempts: 3,
        targetedRecovery: true,
        ...entry.slot.error,
      })),
    ],
    persistentErrors: (previous.persistentErrors ?? []).filter(
      (entry) =>
        !recoveredKeys.has(comparisonTrialKey(entry.stimulusName, { trialIndex: entry.trialIndex })),
    ),
    targetedRecovery: targeted,
  };
  return summarizeComparisonTrials(report, true);
}

/**
 * Run `vally compare` in two-run mode over one eval's baseline vs skilled
 * slices and return the parsed comparison record (or null on failure).
 */
function runCompare(baselineSlice, skilledSlice, outFile) {
  const { bin, prefix } = splitVallyCommand(opts.vally);
  const args = [
    ...prefix,
    "compare",
    "--baseline",
    baselineSlice,
    "--treatment",
    skilledSlice,
    "--judge-model",
    opts["judge-model"],
    "--output",
    outFile,
  ];
  let invocationError;
  try {
    execFileSync(bin, args, { stdio: ["ignore", "ignore", "inherit"] });
  } catch (error) {
    invocationError = error;
  }

  // Vally 0.13 exits nonzero when every comparison trial errors, but it writes
  // the structured comparison report first. That report is exactly what the
  // adapter needs to classify the failures and retry their stable trial slots.
  // A nonzero invocation with no report remains a hard invocation failure.
  const records = existsSync(outFile) ? loadJsonlFile(outFile) : [];
  if (records[0]) return records[0];
  if (invocationError) throw invocationError;
  return null;
}

function runCompareWithRetry(baselineSlice, skilledSlice, outFile) {
  const report = runCompare(baselineSlice, skilledSlice, outFile);
  if (!report) return null;
  const errorCount = report.summary?.erroredCount ?? 0;
  if (errorCount === 0) {
    report.retrySummary = {
      attempts: 1,
      retriedSlots: 0,
      recoveredSlots: 0,
      frozenSuccesses: report?.summary?.trialCount ?? 0,
      recoveredErrors: [],
      persistentErrors: [],
    };
    return report;
  }

  warn(`vally compare returned ${errorCount} errored trial(s); retrying once`);

  let retryReport;
  try {
    retryReport = runCompare(baselineSlice, skilledSlice, `${outFile}.retry`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warn(`vally compare retry failed; keeping the original result (${detail})`);
    const retryError = {
      phase: "comparison_judge",
      kind: "unknown",
      code: "comparison_retry_invocation_failed",
      message: detail,
    };
    const persistentErrors = [];
    for (const stimulus of report.stimuli ?? []) {
      for (const [index, trial] of (stimulus.trials ?? []).entries()) {
        if (!trial.errored) continue;
        const firstAttempt = classifyComparisonError(trial.evidence);
        trial.comparisonAttempt = 2;
        trial.retryError = retryError;
        persistentErrors.push({
          stimulusName: stimulus.stimulusName,
          trialIndex: trial.trialIndex ?? index,
          attempts: 2,
          attemptHistory: [
            { attempt: 1, ...firstAttempt },
            { attempt: 2, ...retryError },
          ],
        });
      }
    }
    report.retrySummary = {
      attempts: 2,
      retriedSlots: errorCount,
      recoveredSlots: 0,
      frozenSuccesses: report?.summary?.trialCount ?? 0,
      recoveredErrors: [],
      persistentErrors,
      retryInvocationError: detail,
    };
    return report;
  }

  const merged = mergeComparisonReports(report, retryReport);
  const mergedErrorCount = merged?.summary?.erroredCount ?? errorCount;
  if (mergedErrorCount < errorCount) {
    warn(`vally compare retry reduced errored trials from ${errorCount} to ${mergedErrorCount} without replacing successful judgments`);
    return merged;
  }

  warn(`vally compare retry did not reduce errored trials; returning the merged report with original judgments and retry diagnostics`);
  return merged;
}

// ---------------------------------------------------------------------------
// Comparison report -> per-skill verdict
// ---------------------------------------------------------------------------

function pct(x) {
  if (typeof x !== "number" || !Number.isFinite(x)) return "—";
  return `${(x * 100).toFixed(1)}%`;
}

function comparisonToVerdict(report, identity, roles, nonActivationStims, targetKind = "skill") {
  const s = report.summary;
  const unmatchedBaseline = report.unmatchedBaseline ?? [];
  const unmatchedTreatment = report.unmatchedTreatment ?? [];
  const unmatchedTrialCount = unmatchedBaseline.length + unmatchedTreatment.length;
  const identityErrors = comparisonTrialIdentityErrors(report);
  const nonActivation = nonActivationStims ?? new Set();
  // Both arms can fail before producing trajectories, leaving no unmatched pair
  // for Vally to report. Preserve those executor failures independently.
  const executorErrors = [
    ["baseline", roles.baselineByStim],
    ["skilled", roles.skilledByStim],
  ].flatMap(([variant, byStimulus]) =>
    [...(byStimulus ?? new Map())].flatMap(([stimulusName, records]) =>
      records.filter((record) => record?.status === "error").map((record) => ({
        phase: "executor",
        kind: "unknown",
        code: "executor_trial_error",
        variant: record.variant ?? variant,
        stimulusName,
        trialIndex: recordTrialIndex(record),
        message: String(record.error ?? "Executor trial failed without an error message"),
      })),
    ),
  );

  // Raw paired trials remain authoritative for report-integrity checks, retry
  // accounting, and within-stimulus reliability. They are not independent task
  // samples, so repeated runs do not enter the cross-stimulus gate directly.
  const trialDirections = (report.stimuli ?? [])
    .flatMap((st) => st.trials ?? [])
    .filter((t) => !t.errored)
    .map(trialDirection);
  const trialWins = trialDirections.filter((d) => d > 0).length;
  const trialLosses = trialDirections.filter((d) => d < 0).length;
  const trialTies = trialDirections.length - trialWins - trialLosses;

  // The summary is what humans read. If it disagrees with the enumerated raw
  // trials, neither representation can be trusted.
  const summaryAgrees =
    trialDirections.length === (s.trialCount ?? 0) &&
    trialWins === (s.wins ?? 0) &&
    trialTies === (s.ties ?? 0) &&
    trialLosses === (s.losses ?? 0);
  if (!summaryAgrees) {
    warn(
      `${identity.plugin}/${identity.skill}: compare summary reports ` +
        `${s.trialCount} trial(s) ${s.wins}W/${s.ties}T/${s.losses}L but stimuli[].trials shows ` +
        `${trialDirections.length} trial(s) ${trialWins}W/${trialTies}T/${trialLosses}L — verdict marked inconclusive`,
    );
  }

  const conclusive =
    s.erroredCount === 0 &&
    executorErrors.length === 0 &&
    unmatchedTrialCount === 0 &&
    summaryAgrees &&
    identityErrors.length === 0;

  // Collapse repeated runs to one vote per stimulus. A stimulus votes in the
  // direction supported by more of its successful runs; an even split or all
  // ties contributes one stimulus-level tie. Explicit dormancy scenarios retain
  // their vote as report-only evidence but do not enter the preference gate:
  // correct dormancy makes the skilled and baseline arms equivalent by design.
  const stimulusVotes = (report.stimuli ?? []).map((stimulus) => {
    const counted = (stimulus.trials ?? []).filter((trial) => !trial.errored);
    const stimulusWins = counted.filter((trial) => trialDirection(trial) > 0).length;
    const stimulusLosses = counted.filter((trial) => trialDirection(trial) < 0).length;
    return {
      stimulusName: stimulus.stimulusName,
      preferenceGateEligible: !nonActivation.has(stimulus.stimulusName),
      runCount: counted.length,
      wins: stimulusWins,
      ties: counted.length - stimulusWins - stimulusLosses,
      losses: stimulusLosses,
      direction: stimulusWins > stimulusLosses ? 1 : stimulusLosses > stimulusWins ? -1 : 0,
    };
  });
  const preferenceVotes = stimulusVotes.filter(
    (vote) => vote.preferenceGateEligible && vote.runCount > 0,
  );
  const excludedVotes = stimulusVotes.filter((vote) => !vote.preferenceGateEligible);
  const scoredExcludedVotes = excludedVotes.filter((vote) => vote.runCount > 0);
  const directions = preferenceVotes.map((vote) => vote.direction);
  const wins = directions.filter((value) => value > 0).length;
  const losses = directions.filter((value) => value < 0).length;
  const ties = directions.length - wins - losses;
  const excludedWins = scoredExcludedVotes.filter((vote) => vote.direction > 0).length;
  const excludedLosses = scoredExcludedVotes.filter((vote) => vote.direction < 0).length;
  const excludedTies = scoredExcludedVotes.length - excludedWins - excludedLosses;

  // Too few distinct stimulus votes for any record to reach significance is an
  // eval-design problem. A stimulus count depressed by comparison errors or
  // unmatched trajectories remains an infrastructure failure instead.
  const underpowered = conclusive && directions.length < MIN_CREDIBLE_STIMULI;

  // The p-value is always the one-sided tail *in the direction the record
  // actually points*, so a reported p never describes the opposite hypothesis
  // to the verdict beside it. `passed` and `regressed` each additionally
  // require that direction, so both read the tail they mean.
  const direction = wins > losses ? "better" : losses > wins ? "worse" : "none";
  const pValue =
    direction === "worse" ? signTestPValue(losses, wins) : signTestPValue(wins, losses);
  const netWin = directions.length ? (wins - losses) / directions.length : 0;
  const credible = pValue <= SIGN_TEST_ALPHA;
  const practicallyMeaningful = Math.abs(netWin) >= MIN_PRACTICAL_NET_WIN;
  const preferencePassed =
    conclusive && !underpowered && direction === "better" && credible && practicallyMeaningful;
  const regressed =
    conclusive && !underpowered && direction === "worse" && credible && practicallyMeaningful;

  // Compare's per-stimulus preference (meanScore + trials), keyed by name so we
  // can attach it to the dashboard scenario carrying the absolute role data.
  const compareByStim = new Map();
  for (const st of report.stimuli ?? []) {
    compareByStim.set(st.stimulusName, st);
  }
  const voteByStim = new Map(stimulusVotes.map((vote) => [vote.stimulusName, vote]));

  const { baselineByStim, skilledByStim, pluginByStim, hasPlugin } = roles;

  const observedStimulusNames = new Set([
    ...skilledByStim.keys(),
    ...baselineByStim.keys(),
    ...(pluginByStim ? pluginByStim.keys() : []),
    ...compareByStim.keys(),
  ]);

  // The authoritative scenario set includes every observed stimulus plus every
  // declared dormancy contract. A missing dormant stimulus is retained as an
  // explicit contract failure rather than disappearing from the verdict.
  const stimulusNames = [
    ...new Set([
      ...observedStimulusNames,
      ...nonActivation,
    ]),
  ].sort();

  const scenarios = stimulusNames.map((name) => {
    const st = compareByStim.get(name);
    const targetSkillName = targetKind === "skill" ? identity.skill : null;
    const expectActivation = !nonActivation.has(name);
    const baseline = roleFromRecords(baselineByStim.get(name), targetSkillName);
    const skilled = roleFromRecords(skilledByStim.get(name), targetSkillName);
    const plugin = hasPlugin
      ? roleFromRecords(pluginByStim.get(name), targetSkillName)
      : null;
    const workKind = stimulusWorkKind(baselineByStim.get(name));

    // Per-scenario preference record, computed once rather than re-derived by
    // each renderer. Dormancy rows retain this evidence even though they do not
    // feed the preference verdict.
    const counted = (st?.trials ?? []).filter((t) => !t.errored);
    const vote = voteByStim.get(name);
    const sWins = vote?.wins ?? 0;
    const sLosses = vote?.losses ?? 0;

    const scenario = {
      scenarioName: name,
      runCount: counted.length,
      direction: sWins > sLosses ? "better" : sLosses > sWins ? "worse" : "none",
      // The scenario's contribution to the verdict, on the gate's own basis.
      netWin: counted.length ? (sWins - sLosses) / counted.length : 0,
      wins: sWins,
      ties: counted.length - sWins - sLosses,
      losses: sLosses,
      // Compare's magnitude-weighted preference for this stimulus. Reported for
      // triage; the gate never reads it.
      meanScore: st?.meanScore ?? 0,
      trials: (st?.trials ?? []).map((t) => ({
        trialIndex: t.trialIndex,
        winner: t.winner,
        magnitude: t.magnitude,
        score: t.score,
        evidence: t.evidence ?? "",
        baselinePassed: t.baselinePassed ?? null,
        treatmentPassed: t.treatmentPassed ?? null,
        errored: t.errored ?? false,
      })),
      // Absolute dashboard fields. `tags.expect_activation: "false"` in the eval spec
      // marks a scenario where the skill should stay dormant. It remains visible
      // as comparison and completion evidence, but it does not vote in the
      // preference gate.
      expectActivation: !nonActivation.has(name),
      preferenceGateEligible: !nonActivation.has(name),
      preferenceGateExclusionReason: nonActivation.has(name)
        ? "activation_contract_only"
        : null,
      observedInAnyRole: observedStimulusNames.has(name),
      timedOut: Boolean(skilled?.timedOut),
      baselineTimedOut: Boolean(baseline?.timedOut),
      stimulusWork: workKind,
      skillActivationIsolated: activationDiagnostics(
        skilled,
        skilledByStim.get(name),
        targetSkillName,
        expectActivation,
        workKind,
        targetKind === "skill",
      ),
      baseline: roleToDashboard(baseline),
      skilledIsolated: roleToDashboard(skilled),
    };
    if (targetKind === "agent") {
      scenario.agentActivationIsolated = { activated: Boolean(skilled?.activated) };
    }
    if (hasPlugin) {
      scenario.skillActivationPlugin = activationDiagnostics(
        plugin,
        pluginByStim.get(name),
        targetSkillName,
        expectActivation,
        workKind,
        targetKind === "skill",
      );
      if (targetKind === "agent") {
        scenario.agentActivationPlugin = { activated: Boolean(plugin?.activated) };
      }
      scenario.skilledPlugin = roleToDashboard(plugin);
    }
    return scenario;
  });

  // This is the authoritative gate evidence. Raw repeated-run outcomes remain
  // available in scenarios[].trials and comparisonTrialEvidence; explicitly
  // excluded dormancy outcomes are summarized separately below.
  const scenarioEvidence = {
    gateEligible: true,
    reason:
      "Authoritative: repeated runs are collapsed to one directional vote per preference-eligible stimulus",
    count: directions.length,
    wins,
    ties,
    losses,
    discordant: wins + losses,
    direction,
    netWin,
    pValue,
    alpha: SIGN_TEST_ALPHA,
  };
  const excludedScenarioEvidence = {
    gateEligible: false,
    reason:
      "Activation-contract-only stimuli are retained but excluded from preference inference",
    exclusionReason: "activation_contract_only",
    count: excludedVotes.length,
    scoredCount: scoredExcludedVotes.length,
    unscoredCount: excludedVotes.length - scoredExcludedVotes.length,
    wins: excludedWins,
    ties: excludedTies,
    losses: excludedLosses,
    discordant: excludedWins + excludedLosses,
  };

  // Vally compare currently exposes aggregate per-arm pass booleans. They are
  // useful telemetry, but may include LLM grader results, so they are explicitly
  // not eligible for a hard completion gate.
  const completionTransitions = {
    gateEligible: false,
    source: "vally_compare_aggregate_pass",
    bothPassed: 0,
    baselineOnly: 0,
    treatmentOnly: 0,
    neitherPassed: 0,
    unknown: 0,
  };
  for (const trial of (report.stimuli ?? []).flatMap((stimulus) => stimulus.trials ?? [])) {
    if (trial.errored || typeof trial.baselinePassed !== "boolean" || typeof trial.treatmentPassed !== "boolean") {
      completionTransitions.unknown++;
    } else if (trial.baselinePassed && trial.treatmentPassed) {
      completionTransitions.bothPassed++;
    } else if (trial.baselinePassed) {
      completionTransitions.baselineOnly++;
    } else if (trial.treatmentPassed) {
      completionTransitions.treatmentOnly++;
    } else {
      completionTransitions.neitherPassed++;
    }
  }

  // `tags.expect_activation: "false"` is an explicit contract on the isolated target
  // skill. Plugin activity cannot prove a violation because the plugin arm does
  // not identify which sibling skill emitted the activity event.
  const activationContractScenarios = scenarios
    .filter((scenario) => scenario.expectActivation === false)
    .map((scenario) => {
      const observedInIsolatedRole = skilledByStim.has(scenario.scenarioName);
      const activated = targetKind === "agent"
        ? scenario.agentActivationIsolated?.activated
        : scenario.skillActivationIsolated?.activated;
      return {
        scenarioName: scenario.scenarioName,
        expected: "dormant",
        observed: activated
          ? "activated"
          : observedInIsolatedRole
            ? "dormant"
            : "missing",
        satisfied: observedInIsolatedRole && !activated,
      };
    });
  const unmatchedDormancyStimuli = [...nonActivation]
    .filter((name) => !observedStimulusNames.has(name))
    .sort();
  const activationContractFailures = activationContractScenarios.filter(
    (scenario) => !scenario.satisfied,
  );
  for (const scenarioName of unmatchedDormancyStimuli) {
    if (!activationContractFailures.some((failure) => failure.scenarioName === scenarioName)) {
      activationContractFailures.push({
        scenarioName,
        expected: "dormant",
        observed: "missing",
        satisfied: false,
      });
    }
  }
  if (unmatchedDormancyStimuli.length > 0) {
    warn(
      `${identity.plugin}/${identity.skill}: ${unmatchedDormancyStimuli.length} dormancy annotation(s) ` +
        `matched no observed stimulus: ${unmatchedDormancyStimuli.join(", ")}`,
    );
  }
  const activationContract = {
    evaluated: true,
    requiredForPass: true,
    source: `isolated_target_${targetKind}_activation`,
    reason:
      "Explicit dormancy expectations are evaluated independently of preference",
    count: activationContractScenarios.length,
    satisfied: activationContractScenarios.length - activationContractFailures.length,
    violated: activationContractFailures.length,
    passed: activationContractFailures.length === 0,
    failures: activationContractFailures,
    scenarios: activationContractScenarios,
    unmatchedDormancyStimuli,
  };
  const passed = preferencePassed && activationContract.passed;

  const sweep = directions.length > 0 && wins === directions.length;
  // The sign test conditions on discordant (non-tie) stimulus votes, so this —
  // not the total stimulus-vote count — decides whether any record could have
  // reached alpha. An eval can clear MIN_CREDIBLE_STIMULI on stimulus votes and
  // still be unwinnable once ties are removed, which is the case the plain
  // "not credible (p > alpha)" wording used to misdescribe as a measured null.
  const discordant = wins + losses;
  const credibility =
    executorErrors.length > 0 || s.erroredCount > 0
      ? `inconclusive (${executorErrors.length > 0 ? "executor" : "comparison"} errors)`
      : unmatchedTrialCount > 0
        ? "inconclusive (unmatched trajectories)"
        : !summaryAgrees
          ? `inconclusive (compare report inconsistent: summary says ${s.trialCount} trial(s) ` +
            `${s.wins}W/${s.ties}T/${s.losses}L, trials show ${trialDirections.length} ` +
            `${trialWins}W/${trialTies}T/${trialLosses}L)`
          : !activationContract.passed
            ? `activation contract failed (${activationContract.violated} explicit dormancy ` +
              `scenario(s) activated the isolated target skill)`
            : underpowered
            ? `underpowered (${directions.length} preference-eligible stimulus vote(s); a credible verdict needs at ` +
              `least ${MIN_CREDIBLE_STIMULI}${sweep ? ", and this eval won every one of them" : ""}) — ` +
              `add distinct, discriminating stimuli; repeated runs do not increase task breadth`
            : credible && direction !== "none" && !practicallyMeaningful
            ? `statistically credible ${direction === "better" ? "improvement" : "preference loss"}, ` +
              `but |net win| ${pct(Math.abs(netWin))} is below the practical floor ` +
              `${pct(MIN_PRACTICAL_NET_WIN)}`
            : passed
              ? "credibly better"
              : regressed
                ? "credibly worse"
                : wins <= losses
                  ? "no improvement"
                  : discordant < MIN_CREDIBLE_STIMULI
                    ? `not credible — ${ties} of ${directions.length} preference-eligible stimulus vote(s) tied, leaving only ` +
                      `${discordant} discordant preference vote(s). The sign test conditions on non-tie ` +
                      `stimulus votes and cannot reach ${SIGN_TEST_ALPHA} below ${MIN_CREDIBLE_STIMULI}, so ` +
                      `no record could have passed here — this is not a measured null. Either the ` +
                      `${targetKind} is inert on these scenarios (make them discriminate) or the eval ` +
                      `needs more distinct stimuli to clear the ties`
                    : `not credible (sign test p=${pValue.toFixed(3)} > ${SIGN_TEST_ALPHA})`;

  const reason =
    `Net win ${netWin >= 0 ? "+" : ""}${pct(netWin)} ` +
    `(${wins}W/${ties}T/${losses}L over ${directions.length} preference-eligible stimulus vote(s), ` +
    `sign test p=${pValue.toFixed(3)}), ` +
    `mean preference ${s.meanScore >= 0 ? "+" : ""}${pct(s.meanScore)}` +
    ` across ${trialDirections.length} paired run(s)` +
    `${excludedScenarioEvidence.count
      ? `, ${excludedScenarioEvidence.count} dormancy stimulus/stimuli excluded from preference`
      : ""}` +
    `${s.erroredCount ? `, ${s.erroredCount} errored` : ""}` +
    `${executorErrors.length ? `, executor errors: ${executorErrors.length}` : ""}` +
    `${unmatchedTrialCount ? `, ${unmatchedTrialCount} unmatched` : ""} — ${credibility}`;

  const unresolvedErrors = (report.stimuli ?? []).flatMap((stimulus) =>
    (stimulus.trials ?? [])
      .map((trial, index) => ({ trial, index }))
      .filter(({ trial }) => trial.errored)
      .map(({ trial, index }) => ({
        ...(() => {
          const firstAttempt = classifyComparisonError(trial.evidence);
          const finalAttempt = trial.retryError ?? firstAttempt;
          const attempts = trial.comparisonAttempt ?? report.retrySummary?.attempts ?? 1;
          return {
            stimulusName: stimulus.stimulusName,
            trialIndex: trial.trialIndex ?? index,
            attempts,
            ...finalAttempt,
            attemptHistory:
              attempts > 1
                ? [
                    { attempt: 1, ...firstAttempt },
                    { attempt: 2, ...finalAttempt },
                  ]
                : [{ attempt: 1, ...firstAttempt }],
          };
        })(),
      })),
  );
  const recoveredErrors = report.retrySummary?.recoveredErrors ?? [];

  let state;
  let stateReason;
  if (!conclusive) {
    state = VERDICT_STATES.INVALID_INCONCLUSIVE;
    stateReason =
      identityErrors.length > 0
        ? { code: identityErrors[0].code, phase: "comparison_pairing" }
        : executorErrors.length > 0
          ? { code: "executor_trial_error", phase: "executor" }
          : unresolvedErrors.length > 0
            ? { code: "comparison_judge_error", phase: "comparison_judge" }
            : unmatchedTrialCount > 0
              ? { code: "unmatched_trajectories", phase: "comparison_pairing" }
              : { code: "comparison_summary_mismatch", phase: "adapter" };
  } else if (!activationContract.passed) {
    state = VERDICT_STATES.VALID_NO_CHANGE;
    stateReason = { code: "activation_contract_failed", phase: "activation" };
  } else if (underpowered) {
    state = VERDICT_STATES.INVALID_INCONCLUSIVE;
    stateReason = { code: "underpowered", phase: "eval_design" };
  } else if (credible && direction !== "none" && !practicallyMeaningful) {
    state = VERDICT_STATES.VALID_NO_CHANGE;
    stateReason = { code: "practical_effect_below_floor", phase: "decision" };
  } else if (passed) {
    state = VERDICT_STATES.VALID_PASS;
    stateReason = { code: "credible_preference_improvement", phase: "decision" };
  } else if (regressed) {
    // A credible ordinal preference loss is useful triage evidence, but it is
    // not an objective task-completion regression. Keep the legacy `regressed`
    // field for compatibility and make the new state explicit about that limit.
    state = VERDICT_STATES.VALID_NO_CHANGE;
    stateReason = { code: "preference_regression_report_only", phase: "decision" };
  } else {
    state = VERDICT_STATES.VALID_NO_CHANGE;
    stateReason = { code: "no_credible_preference_change", phase: "decision" };
  }
  const noChangeDiagnosis = classifyNoChangeEvidence({
    wins,
    ties,
    losses,
    discordant,
    minCredibleStimuli: MIN_CREDIBLE_STIMULI,
    reasonCode: stateReason.code,
  });

  return {
    skillName: identity.skill,
    skillPath: identity.skillPath,
    skillKind: targetKind,
    state,
    stateReason,
    noChangeDiagnosis,
    conclusive,
    underpowered,
    minCredibleStimuli: MIN_CREDIBLE_STIMULI,
    // Compatibility alias retained for schema-version-2 consumers.
    minCredibleTrials: MIN_CREDIBLE_STIMULI,
    practicalSignificance: {
      netWin: Math.abs(netWin),
      minimum: MIN_PRACTICAL_NET_WIN,
      passed: practicallyMeaningful,
    },
    passed,
    regressed,
    preferenceRegressed: regressed,
    // The deciding statistic: one vote per distinct stimulus, with repeated
    // runs collapsed before the exact one-sided sign test.
    // credibility. Magnitude-free, so it cannot reverse when the judge upgrades
    // a win from "slightly-better" to "much-better".
    netWin,
    signTest: {
      wins,
      ties,
      losses,
      discordant,
      // One-sided tail for `direction` — "better" and "none" use the
      // improvement tail, "worse" the regression tail.
      direction,
      pValue,
      alpha: SIGN_TEST_ALPHA,
    },
    // Vally's magnitude-weighted preference, reported for triage. NOT the gate.
    meanScore: s.meanScore,
    confidenceInterval: { low: s.ciLow, high: s.ciHigh, level: 0.95 },
    winRate: directions.length ? wins / directions.length : 0,
    wins,
    ties,
    losses,
    stimulusVoteCount: directions.length,
    // Compatibility alias retained for schema-version-2 consumers.
    trialCount: directions.length,
    comparisonTrialEvidence: {
      gateEligible: false,
      reason:
        "Reliability only: all repeated runs, including preference-excluded dormancy runs, are retained",
      count: trialDirections.length,
      wins: trialWins,
      ties: trialTies,
      losses: trialLosses,
      winRate: s.winRate,
    },
    erroredCount: s.erroredCount,
    unmatchedTrialCount,
    unmatchedBaseline,
    unmatchedTreatment,
    mcnemar: s.mcnemar,
    metricDeltas: s.metricDeltas,
    scenarioEvidence,
    excludedScenarioEvidence,
    activationContract,
    completionTransitions,
    failureClassification: {
      source: "executor_errors_and_failed_grades",
      reason:
        "Each failed run is attributed to routing, tool/execution, post-activation continuation, " +
        "or content quality; implementation stops count only continuation-class activation-only " +
        "failures on stimuli whose baseline edited files",
      isolated: sumFailureClasses(scenarios, "skillActivationIsolated"),
      plugin: hasPlugin ? sumFailureClasses(scenarios, "skillActivationPlugin") : null,
    },
    comparisonAttempts: report.retrySummary ?? {
      attempts: 1,
      retriedSlots: 0,
      recoveredSlots: 0,
      frozenSuccesses: trialDirections.length,
      recoveredErrors: [],
      persistentErrors: [],
    },
    errors: [...identityErrors, ...executorErrors, ...unresolvedErrors],
    recoveredErrors,
    scenarios,
    reason,
  };
}

function verdictSummaryLine(v) {
  const icon =
    v.state === VERDICT_STATES.INVALID_INCONCLUSIVE || !v.conclusive
      ? "⚠️"
      : v.state === VERDICT_STATES.VALID_REGRESSION
        ? "🔻"
        : v.stateReason?.code === "activation_contract_failed"
          ? "⛔"
        : v.passed
          ? "✅"
          : v.preferenceRegressed
            ? "📉"
            : "❌";
  // Ordered and signed by net win, on the same basis as the verdict, so a line
  // can never point ▼ for a scenario contributing a positive net win.
  const scenarios = v.scenarios
    .map(
      (s) =>
        `    ${s.netWin > 0 ? "▲" : s.netWin < 0 ? "▼" : "="} ${s.scenarioName} ` +
        `(net ${s.netWin >= 0 ? "+" : ""}${pct(s.netWin)}, ${s.wins}W/${s.ties}T/${s.losses}L)`,
    )
    .join("\n");
  return `${icon} ${v.skillName}: ${v.reason}${scenarios ? "\n" + scenarios : ""}`;
}

function invalidVerdict(identity, cause, message, accounting = {}, targetKind = "skill") {
  const error = {
    phase: cause.phase,
    kind: cause.kind ?? "permanent",
    code: cause.code,
    message,
  };
  return {
    skillName: identity.skill,
    skillPath: identity.skillPath,
    skillKind: targetKind,
    state: VERDICT_STATES.INVALID_INCONCLUSIVE,
    stateReason: { code: cause.code, phase: cause.phase },
    conclusive: false,
    underpowered: false,
    minCredibleStimuli: MIN_CREDIBLE_STIMULI,
    minCredibleTrials: MIN_CREDIBLE_STIMULI,
    passed: false,
    regressed: false,
    preferenceRegressed: false,
    netWin: 0,
    signTest: {
      wins: 0,
      ties: 0,
      losses: 0,
      discordant: 0,
      direction: "none",
      pValue: 1,
      alpha: SIGN_TEST_ALPHA,
    },
    scenarioEvidence: {
      gateEligible: false,
      reason: "No complete comparison was available",
      count: 0,
      wins: 0,
      ties: 0,
      losses: 0,
      discordant: 0,
      direction: "none",
      netWin: 0,
      pValue: 1,
      alpha: SIGN_TEST_ALPHA,
    },
    excludedScenarioEvidence: {
      gateEligible: false,
      reason: "No complete comparison was available",
      exclusionReason: "activation_contract_only",
      count: 0,
      scoredCount: 0,
      unscoredCount: 0,
      wins: 0,
      ties: 0,
      losses: 0,
      discordant: 0,
    },
    activationContract: {
      evaluated: false,
      requiredForPass: true,
      source: "isolated_target_skill_activation",
      reason: "No activation contract could be evaluated",
      count: 0,
      satisfied: 0,
      violated: 0,
      passed: null,
      failures: [],
      scenarios: [],
      unmatchedDormancyStimuli: [],
    },
    completionTransitions: {
      gateEligible: false,
      source: "vally_compare_aggregate_pass",
      bothPassed: 0,
      baselineOnly: 0,
      treatmentOnly: 0,
      neitherPassed: 0,
      unknown: 0,
    },
    comparisonAttempts: {
      attempts: 0,
      retriedSlots: 0,
      recoveredSlots: 0,
      frozenSuccesses: 0,
      recoveredErrors: [],
      persistentErrors: [],
    },
    meanScore: null,
    confidenceInterval: { low: null, high: null, level: 0.95 },
    winRate: 0,
    wins: 0,
    ties: 0,
    losses: 0,
    stimulusVoteCount: 0,
    trialCount: 0,
    comparisonTrialEvidence: {
      gateEligible: false,
      reason: "No complete comparison was available",
      count: 0,
      wins: 0,
      ties: 0,
      losses: 0,
      winRate: 0,
    },
    erroredCount: 0,
    unmatchedTrialCount: 0,
    unmatchedBaseline: [],
    unmatchedTreatment: [],
    mcnemar: null,
    metricDeltas: [],
    scenarios: [],
    errors: [error],
    recoveredErrors: [],
    accounting,
    reason: message,
  };
}

// ---------------------------------------------------------------------------
// Execution provenance
// ---------------------------------------------------------------------------

const EXECUTION_CONTEXT_SCHEMA_VERSION = 1;
const NATIVE_PROVENANCE_EVENT =
  /"type"\s*:\s*"(?:session\.start|session\.model_change|assistant\.message)"/;

function findSessionMetadataFiles(root) {
  const found = [];
  const pending = [root];
  while (pending.length > 0) {
    const dir = pending.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile() && entry.name === "metadata.json") found.push(full);
    }
  }
  return found;
}

/**
 * Index Vally native session logs (<trial>/metadata.json + events.jsonl) by
 * trajectory id, which equals results.jsonl `trajectory.id`. Later roots win,
 * so executor-retry logs supersede an original attempt with the same id.
 */
function indexNativeSessionLogs(roots) {
  const index = new Map();
  for (const root of roots ?? []) {
    if (!root || !existsSync(root)) continue;
    for (const metadataPath of findSessionMetadataFiles(root)) {
      let metadata;
      try {
        metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
      } catch {
        continue;
      }
      if (typeof metadata?.trajectoryId !== "string") continue;
      // metadata.eventsPath is the runner's absolute path; the artifact may be
      // relocated, so resolve the log next to its metadata instead.
      index.set(metadata.trajectoryId, { dir: dirname(metadataPath), metadata });
    }
  }
  return index;
}

/**
 * Read the runtime's own account of one session: which runtime and model ran
 * it, with what reasoning effort and context tier, and how the last assistant
 * message ended. Finish reasons are not available because the runtime emits
 * assistant.usage as an ephemeral event that is never persisted.
 */
function summarizeNativeSession(entry) {
  const summary = {
    sessionLog: false,
    runtimeVersion: null,
    producer: null,
    selectedModel: null,
    providerId: null,
    reasoningEffort: null,
    contextTier: null,
    modelChanges: 0,
    terminalPhase: null,
    apiProvider: null,
  };
  if (!entry) return summary;
  let text;
  try {
    text = readFileSync(join(entry.dir, "events.jsonl"), "utf8");
  } catch {
    return summary;
  }
  summary.sessionLog = true;
  let sawStart = false;
  let lastAssistant = null;
  for (const line of text.split("\n")) {
    if (!NATIVE_PROVENANCE_EVENT.test(line)) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const data = event?.data ?? {};
    if (event.type === "session.start" && !sawStart) {
      sawStart = true;
      summary.runtimeVersion = data.copilotVersion ?? null;
      summary.producer = data.producer ?? null;
      summary.selectedModel = data.selectedModel ?? null;
      summary.providerId = data.providerId ?? null;
      // The runtime omits or nulls these when it applies its own default.
      summary.reasoningEffort = data.reasoningEffort ?? "default";
      summary.contextTier = data.contextTier ?? "default";
    } else if (event.type === "session.model_change") {
      summary.modelChanges += 1;
      if (data.newModel) summary.selectedModel = data.newModel;
      if (data.reasoningEffort !== undefined) {
        summary.reasoningEffort = data.reasoningEffort ?? "default";
      }
      if (data.contextTier !== undefined) {
        summary.contextTier = data.contextTier ?? "default";
      }
    } else if (event.type === "assistant.message" && !data.parentToolCallId) {
      lastAssistant = data;
    }
  }
  if (lastAssistant) {
    summary.terminalPhase = lastAssistant.phase ?? "unspecified";
    summary.apiProvider =
      lastAssistant.serverTools?.provider ?? lastAssistant.reasoningBlocks?.provider ?? null;
    // session.start omits providerId for the default provider.
    summary.providerId ??= lastAssistant.providerId ?? null;
  }
  return summary;
}

function emptyObservedProvenance() {
  return {
    trials: 0,
    trialsWithSessionLog: 0,
    missingSessionLogs: 0,
    runtimeVersions: {},
    producers: {},
    models: {},
    providerIds: {},
    apiProviders: {},
    reasoningEfforts: {},
    contextTiers: {},
    terminalPhases: {},
    modelChangeTrials: 0,
  };
}

function countInto(map, value) {
  const key = value ?? "unknown";
  map[key] = (map[key] ?? 0) + 1;
}

function addObservedProvenance(observed, session) {
  observed.trials += 1;
  if (!session.sessionLog) {
    observed.missingSessionLogs += 1;
    return;
  }
  observed.trialsWithSessionLog += 1;
  countInto(observed.runtimeVersions, session.runtimeVersion);
  countInto(observed.producers, session.producer);
  countInto(observed.models, session.selectedModel);
  countInto(observed.providerIds, session.providerId);
  countInto(observed.apiProviders, session.apiProvider);
  countInto(observed.reasoningEfforts, session.reasoningEffort);
  countInto(observed.contextTiers, session.contextTier);
  countInto(observed.terminalPhases, session.terminalPhase ?? "none");
  if (session.modelChanges > 0) observed.modelChangeTrials += 1;
}

function loadExecutionManifest(path) {
  if (!path) return { status: "not_provided", manifest: null };
  try {
    return { status: "loaded", manifest: JSON.parse(readFileSync(path, "utf8")) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn(`execution context manifest ${path} is unreadable (${detail}); toolchain identity omitted`);
    return { status: "unreadable", manifest: null };
  }
}

/**
 * Build verdict.executionContext: the requested configuration, the toolchain
 * and per-model tool-schema identity from runtime-identity.mjs, and what each
 * trial's native session log reports it actually ran with. Every field
 * degrades to null/zero counts rather than failing the verdict.
 */
function buildExecutionContext({ recordsByVariant, nativeIndex, manifestResult, requested }) {
  const observed = emptyObservedProvenance();
  const byVariant = {};
  let executorRecovered = false;
  for (const [variant, records] of Object.entries(recordsByVariant ?? {})) {
    if (!records || records.length === 0) continue;
    const variantObserved = emptyObservedProvenance();
    for (const record of records) {
      if (record.executorRetry?.recoveredFrom) executorRecovered = true;
      const trajectoryId = record.trajectory?.id;
      const session = summarizeNativeSession(
        trajectoryId ? nativeIndex?.get(trajectoryId) : null,
      );
      addObservedProvenance(observed, session);
      addObservedProvenance(variantObserved, session);
    }
    byVariant[variant] = variantObserved;
  }
  const manifest = manifestResult?.manifest ?? null;
  return {
    schemaVersion: EXECUTION_CONTEXT_SCHEMA_VERSION,
    requested: {
      model: requested?.model ?? null,
      judgeModel: requested?.judgeModel ?? null,
      reasoningEffort: requested?.reasoningEffort ?? "default",
      contextTier: requested?.contextTier ?? "default",
    },
    identityManifest: {
      status: manifestResult?.status ?? "not_provided",
      generatedAt: manifest?.generatedAt ?? null,
      platform: manifest?.platform ?? null,
    },
    toolchain: manifest?.toolchain ?? null,
    toolSchemas: manifest?.toolSchemas ?? null,
    observed,
    byVariant,
    executorRecovered,
    finishReason: {
      available: false,
      reason:
        "The Copilot runtime emits assistant.usage (finish reason) as an ephemeral event that " +
        "is not persisted to session logs; terminalPhases records how the last message ended",
    },
  };
}

function writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext = null) {
  const results = {
    schemaVersion: 5,
    evalFile,
    model: opts.model,
    judgeModel: opts["judge-model"],
    timestamp: new Date().toISOString(),
    expectedEval,
    // Also stamp evalFile on the verdict so it survives downstream merges that
    // concatenate verdicts from many results.json files (e.g. dashboard publish).
    verdicts: [{ ...verdict, evalFile, ...(executionContext ? { executionContext } : {}) }],
  };
  const evalOutDir = join(outputRoot, identity.plugin, identity.skill);
  mkdirSync(evalOutDir, { recursive: true });
  const outputPath = join(evalOutDir, "results.json");
  writeFileSync(outputPath, JSON.stringify(results, null, 2));
  return outputPath;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const runDir = resolve(opts["experiment-dir"]);
  const outputRoot = resolve(opts["output-root"]);
  const baselineFile = join(runDir, opts["baseline-variant"], "results.jsonl");
  const skilledFile = join(runDir, opts["skilled-variant"], "results.jsonl");
  const pluginFile = join(runDir, opts["plugin-variant"], "results.jsonl");

  const baselineRecords = existsSync(baselineFile) ? loadJsonlFile(baselineFile) : [];
  const skilledRecords = existsSync(skilledFile) ? loadJsonlFile(skilledFile) : [];
  const hasPlugin = existsSync(pluginFile);
  const pluginRecords = hasPlugin ? loadJsonlFile(pluginFile) : [];
  console.log(
    `Loaded ${baselineRecords.length} baseline + ${skilledRecords.length} skilled` +
      `${hasPlugin ? ` + ${pluginRecords.length} plugin` : " (no plugin variant)"} outcomes from ${runDir}`,
  );

  const baselineByEval = groupByEval(baselineRecords);
  const skilledByEval = groupByEval(skilledRecords);
  const pluginByEval = groupByEval(pluginRecords);

  // Optional overfitting results (from `skill-validator overfitting`), keyed by
  // `${plugin}/${skill}` so each verdict can be annotated below. Absent file =>
  // empty map => verdict.overfittingResult stays null (byte-identical output).
  const overfittingMap = loadOverfittingMap(opts.overfitting);

  const expectedManifestProvided = Boolean(opts["expected-evals"]);
  const expectedEvals = loadExpectedEvalFiles(opts["expected-evals"]);
  const replayContracts = loadReplayActivationContracts(opts["replay-activation-contract"]);
  const expectedSet = new Set(expectedEvals);
  const observedEvals = [...new Set([...baselineByEval.keys(), ...skilledByEval.keys()])].map(
    normalizeEvalFile,
  );
  const observedSet = new Set(observedEvals);
  const missingEvals = expectedEvals.filter((evalFile) => !observedSet.has(evalFile));
  // Include the declared manifest first so an eval missing from both variants
  // still receives an explicit invalid result instead of disappearing.
  const allEvals = [...new Set([...expectedEvals, ...observedEvals])].sort();
  if (replayContracts && (Object.keys(replayContracts).length !== allEvals.length
    || allEvals.some((evalFile) => !Object.hasOwn(replayContracts, evalFile)))) {
    throw new Error("Replay activation contracts must cover every eval exactly");
  }

  const workDir = mkdtempSync(join(tmpdir(), "vally-adapt-"));
  // Provenance inputs are shared by every eval in this run. Executor-retry
  // roots are searched after the experiment dir so recovered slots win.
  const nativeIndex = indexNativeSessionLogs([runDir, ...(opts["session-log-root"] ?? [])]);
  const manifestResult = loadExecutionManifest(opts["execution-context"]);
  const requestedExecution = {
    model: opts.model ?? null,
    judgeModel: opts["judge-model"] ?? null,
    reasoningEffort: opts["reasoning-effort"] || "default",
    contextTier: opts["context-tier"] || "default",
  };
  console.log(`Indexed ${nativeIndex.size} native session log(s) for execution provenance`);
  let written = 0;
  let incomplete = 0;
  const invalidEvals = [];
  const measurementInvalidEvals = [];
  const unexpectedEvals = [];
  const recordInvalidEval = (evalFile, verdict) => {
    invalidEvals.push(evalFile);
    // Underpowered instruments are tracked separately as design debt. Every
    // other invalid state is measurement failure and must fail the matrix leg.
    if (verdict.stateReason?.code !== "underpowered") {
      measurementInvalidEvals.push(evalFile);
    }
  };
  try {
    for (const evalFile of allEvals) {
      const { skill, plugin, skillPath } = evalIdentity(evalFile);
      const identity = { skill, plugin, skillPath };
      const expectedEval = !expectedManifestProvided || expectedSet.has(normalizeEvalFile(evalFile));
      const skilled = skilledByEval.get(evalFile) ?? [];
      const baseline = baselineByEval.get(evalFile) ?? [];
      const pluginRecs = pluginByEval.get(evalFile) ?? [];
      const executionContext = buildExecutionContext({
        recordsByVariant: {
          [opts["baseline-variant"]]: baseline,
          [opts["skilled-variant"]]: skilled,
          [opts["plugin-variant"]]: pluginRecs,
        },
        nativeIndex,
        manifestResult,
        requested: requestedExecution,
      });

      if (!expectedEval) {
        unexpectedEvals.push(evalFile);
      }
      if (skilled.length === 0 && baseline.length === 0) {
        const message = `${plugin}/${skill}: baseline and skilled variants produced no records`;
        warn(message);
        const verdict = invalidVerdict(
          identity,
          { code: "missing_baseline_and_skilled_records", phase: "executor" },
          message,
          { baselineRecords: 0, skilledRecords: 0, pluginRecords: pluginRecs.length },
        );
        const outputPath = writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext);
        console.log(`\n${verdictSummaryLine(verdict)}\n  → ${outputPath}`);
        recordInvalidEval(evalFile, verdict);
        written++;
        incomplete++;
        continue;
      }
      if (skilled.length === 0) {
        const message = `${plugin}/${skill}: skilled variant produced no records`;
        warn(message);
        const verdict = invalidVerdict(
          identity,
          { code: "missing_skilled_records", phase: "executor" },
          message,
          { baselineRecords: baseline.length, skilledRecords: 0, pluginRecords: pluginRecs.length },
        );
        const outputPath = writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext);
        console.log(`\n${verdictSummaryLine(verdict)}\n  → ${outputPath}`);
        recordInvalidEval(evalFile, verdict);
        written++;
        incomplete++;
        continue;
      }
      if (baseline.length === 0) {
        const message = `${plugin}/${skill}: baseline variant produced no records — cannot compare`;
        warn(message);
        const verdict = invalidVerdict(
          identity,
          { code: "missing_baseline_records", phase: "executor" },
          message,
          { baselineRecords: 0, skilledRecords: skilled.length, pluginRecords: pluginRecs.length },
        );
        const outputPath = writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext);
        console.log(`\n${verdictSummaryLine(verdict)}\n  → ${outputPath}`);
        recordInvalidEval(evalFile, verdict);
        written++;
        incomplete++;
        continue;
      }

      let nonActivationStimuli;
      try {
        nonActivationStimuli = replayContracts
          ? replayNonActivationStimuli(replayContracts, evalFile)
          : readNonActivationStimuli(evalFile, opts["repo-root"]);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const message = `${plugin}/${skill}: ${detail}`;
        warn(message);
        const verdict = invalidVerdict(
          identity,
          { code: "eval_spec_unreadable", phase: "adapter", kind: "permanent" },
          message,
          {
            baselineRecords: baseline.length,
            skilledRecords: skilled.length,
            pluginRecords: pluginRecs.length,
          },
        );
        const outputPath = writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext);
        console.log(`\n${verdictSummaryLine(verdict)}\n  → ${outputPath}`);
        recordInvalidEval(evalFile, verdict);
        written++;
        incomplete++;
        continue;
      }
      if (replayContracts) {
        assertReplayStimulusCoverage(
          replayContracts, evalFile, baseline, skilled, { stimuli: [] }, nonActivationStimuli,
        );
      }

      const baselineSlice = join(workDir, `${plugin}__${skill}__baseline.jsonl`);
      const skilledSlice = join(workDir, `${plugin}__${skill}__skilled.jsonl`);
      const compareOut = join(workDir, `${plugin}__${skill}__compare.jsonl`);
      writeFileSync(baselineSlice, baseline.map((r) => JSON.stringify(r)).join("\n") + "\n");
      writeFileSync(skilledSlice, skilled.map((r) => JSON.stringify(r)).join("\n") + "\n");

      let report;
      try {
        report = runCompareWithRetry(baselineSlice, skilledSlice, compareOut);
        if (report) {
          // A slice-level retry re-judges every trial, so a single unlucky judge
          // session can stall twice and strand an otherwise-complete measurement.
          // Re-judge only the still-errored transient slots, one slot at a time,
          // from the executor trajectories already preserved in the slices above.
          report = recoverTransientComparisonSlots(report, {
            baselineRecords: baseline,
            skilledRecords: skilled,
            baselineVariant: opts["baseline-variant"],
            skilledVariant: opts["skilled-variant"],
            workDir,
            filePrefix: `${plugin}__${skill}`,
          });
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const message = `${plugin}/${skill}: vally compare failed (${detail})`;
        warn(message);
        const verdict = invalidVerdict(
          identity,
          { code: "comparison_invocation_failed", phase: "comparison_judge", kind: "unknown" },
          message,
          { baselineRecords: baseline.length, skilledRecords: skilled.length, pluginRecords: pluginRecs.length },
        );
        const outputPath = writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext);
        console.log(`\n${verdictSummaryLine(verdict)}\n  → ${outputPath}`);
        recordInvalidEval(evalFile, verdict);
        written++;
        incomplete++;
        continue;
      }
      if (!report) {
        const message = `${plugin}/${skill}: vally compare produced no comparison record`;
        warn(message);
        const verdict = invalidVerdict(
          identity,
          { code: "comparison_record_missing", phase: "comparison_judge", kind: "unknown" },
          message,
          { baselineRecords: baseline.length, skilledRecords: skilled.length, pluginRecords: pluginRecs.length },
        );
        const outputPath = writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext);
        console.log(`\n${verdictSummaryLine(verdict)}\n  → ${outputPath}`);
        recordInvalidEval(evalFile, verdict);
        written++;
        incomplete++;
        continue;
      }
      const unmatchedCount =
        (report.unmatchedBaseline?.length ?? 0) + (report.unmatchedTreatment?.length ?? 0);
      if (unmatchedCount > 0) {
        warn(`${plugin}/${skill}: vally compare reported ${unmatchedCount} unmatched trajectory(s)`);
      }
      if (replayContracts) {
        assertReplayStimulusCoverage(
          replayContracts, evalFile, baseline, skilled, report, nonActivationStimuli,
        );
      }

      const roles = {
        baselineByStim: groupByStimulus(baseline),
        skilledByStim: groupByStimulus(skilled),
        pluginByStim: hasPlugin ? groupByStimulus(pluginRecs) : null,
        hasPlugin: hasPlugin && pluginRecs.length > 0,
      };
      if (hasPlugin && pluginRecs.length === 0) {
        warn(`${plugin}/${skill}: plugin variant produced no records — Plugin columns omitted for this skill`);
      }

      let verdict;
      try {
        verdict = comparisonToVerdict(
          report,
          identity,
          roles,
          nonActivationStimuli,
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const message = `${plugin}/${skill}: vally comparison report is invalid (${detail})`;
        warn(message);
        verdict = invalidVerdict(
          identity,
          { code: "comparison_report_invalid", phase: "adapter", kind: "permanent" },
          message,
          {
            baselineRecords: baseline.length,
            skilledRecords: skilled.length,
            pluginRecords: pluginRecs.length,
          },
        );
        const outputPath = writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext);
        console.log(`\n${verdictSummaryLine(verdict)}\n  → ${outputPath}`);
        recordInvalidEval(evalFile, verdict);
        written++;
        incomplete++;
        continue;
      }
      if (!expectedEval) {
        verdict.state = VERDICT_STATES.INVALID_INCONCLUSIVE;
        verdict.stateReason = { code: "unexpected_eval", phase: "adapter" };
        verdict.conclusive = false;
        verdict.passed = false;
        verdict.regressed = false;
        verdict.preferenceRegressed = false;
        verdict.errors.push({
          phase: "adapter",
          kind: "permanent",
          code: "unexpected_eval",
          message: `${evalFile} was observed but was not in the expected-eval manifest`,
        });
        verdict.reason = `${verdict.reason}; observed eval was not in the expected-eval manifest`;
      }
      // Only annotate when --overfitting was supplied, so output is
      // byte-identical to before when the flag is absent.
      if (opts.overfitting) {
        verdict.overfittingResult = overfittingMap.get(`${plugin}/${skill}`) ?? null;
      }
      const outputPath = writeVerdictResults(outputRoot, evalFile, identity, verdict, expectedEval, executionContext);
      written++;
      if (verdict.state === VERDICT_STATES.INVALID_INCONCLUSIVE) {
        recordInvalidEval(evalFile, verdict);
        incomplete++;
      }

      console.log(`\n${verdictSummaryLine(verdict)}\n  → ${outputPath}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  const incompleteNote = incomplete > 0 ? ` (${incomplete} eval(s) incomplete — see warnings above)` : "";
  mkdirSync(outputRoot, { recursive: true });
  writeFileSync(
    join(outputRoot, "adapter-summary.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        expectedManifestProvided,
        expectedEvalCount: expectedEvals.length,
        observedEvalCount: observedEvals.length,
        writtenResultCount: written,
        missingEvalCount: missingEvals.length,
        unexpectedEvalCount: unexpectedEvals.length,
        invalidEvalCount: invalidEvals.length,
        measurementInvalidEvalCount: measurementInvalidEvals.length,
        missingEvals,
        invalidEvals,
        measurementInvalidEvals,
        unexpectedEvals,
      },
      null,
      2,
    ),
  );
  console.log(`\nWrote ${written} results.json file(s) under ${outputRoot}${incompleteNote}`);
}

// Run main() only when executed directly (not when imported for testing), so
// the pure transformation helpers below can be unit-tested in isolation.
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}

export {
  loadReplayActivationContracts,
  replayNonActivationStimuli,
  assertReplayStimulusCoverage,
  roleFromRecords,
  roleToDashboard,
  continuedAfterSkillActivation,
  postActivationFromRecords,
  postActivationOutcome,
  firstToolAfterSkillActivation,
  stimulusWorkKind,
  failureClassesFromRecords,
  activationDiagnostics,
  sumFailureClasses,
  indexNativeSessionLogs,
  summarizeNativeSession,
  buildExecutionContext,
  loadExecutionManifest,
  groupByStimulus,
  stimulusOf,
  comparisonToVerdict,
  evalIdentity,
  readNonActivationStimuli,
  splitVallyCommand,
  signTestPValue,
  trialDirection,
  classifyNoChangeEvidence,
  classifyComparisonError,
  mergeComparisonReports,
  recoverTransientComparisonSlots,
  transientComparisonSlots,
  MAX_TARGETED_COMPARISON_SLOTS,
  loadExpectedEvalFiles,
  normalizeEvalFile,
  VERDICT_STATES,
  MIN_CREDIBLE_STIMULI,
  MIN_PRACTICAL_NET_WIN,
  SIGN_TEST_ALPHA,
};
