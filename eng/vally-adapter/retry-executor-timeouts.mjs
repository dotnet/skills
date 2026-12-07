#!/usr/bin/env node

/**
 * Retry transient Vally executor failures without rerunning successful slots.
 *
 * Vally can rerun one eval and variant, but it cannot resume a partial
 * experiment. This tool runs that narrow retry and merges only successful
 * records whose first attempt hit a recognized transient executor failure.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

import { normalizeEvalFile, splitVallyCommand } from "./adapt.mjs";

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const SESSION_IDLE_TIMEOUT_PATTERN =
  /\bTimeout after \d+ms waiting for session\.idle\b/i;
const STIMULUS_WALL_CLOCK_TIMEOUT_PATTERN =
  /^Stimulus '.+' timed out after \d+ ms during turn \d+ of \d+$/i;
const SESSION_DISCONNECT_PATTERN =
  /^(?:Trial failed:\s*)?Session disconnected while waiting for a response$/i;
const TRANSIENT_EXECUTOR_ERROR_PATTERNS = [
  SESSION_IDLE_TIMEOUT_PATTERN,
  STIMULUS_WALL_CLOCK_TIMEOUT_PATTERN,
  SESSION_DISCONNECT_PATTERN,
];
const REQUIRED_VARIANTS = new Set(["baseline", "skilled"]);

const { values: opts } = parseArgs({
  args: isMain ? process.argv.slice(2) : [],
  options: {
    "experiment-file": { type: "string" },
    "experiment-dir": { type: "string" },
    "retry-output-dir": { type: "string" },
    summary: { type: "string" },
    vally: { type: "string", default: "npx @microsoft/vally-cli" },
    workers: { type: "string", default: "5" },
    "max-groups": { type: "string", default: "6" },
    "max-attempts-per-group": { type: "string", default: "2" },
    "systemic-slot-ratio": { type: "string", default: "0.5" },
    "time-budget-minutes": { type: "string", default: "0" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});

if (
  isMain &&
  (opts.help ||
    !opts["experiment-file"] ||
    !opts["experiment-dir"] ||
    !opts["retry-output-dir"] ||
    !opts.summary)
) {
  console.log(`Usage:
  node retry-executor-timeouts.mjs --experiment-file <file> \
    --experiment-dir <run-dir> --retry-output-dir <dir> --summary <file> [options]

Retries only trial-result records with a recognized transient executor failure.
Each affected eval/variant group is rerun up to the configured bounded attempt
limit. When more groups are affected than the group budget allows, whole evals
are retried in priority order (most failed slots first, then cheapest rerun)
and the rest stay unresolved. Recovery is skipped as systemic only when the
groups exceed the budget and the failed slots exceed the configured share of
all baseline and skilled slots.
Successful first-attempt and recovered slots are never replaced, and
unresolved retries remain errors for the adapter gate.

Options:
  --vally "<cmd>"                Vally CLI invocation (default: npx @microsoft/vally-cli)
  --workers <n>                  Workers for each targeted retry (default: 5)
  --max-groups <n>               Maximum eval/variant groups to retry (default: 6)
  --max-attempts-per-group <n>   Maximum targeted retry passes per group (default: 2;
                                 recorded as total attempts 2 and 3)
  --systemic-slot-ratio <r>      Above the group budget, skip recovery when failed slots
                                 exceed this share of all baseline and skilled slots
                                 (default: 0.5)
  --time-budget-minutes <n>      Do not start a retry pass after this budget; 0 means
                                 no budget (default: 0)
  --help                         Show this help`);
  process.exit(opts.help ? 0 : 1);
}

function parseJsonl(content) {
  return content
    .trim()
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function loadJsonl(path) {
  return parseJsonl(readFileSync(path, "utf8"));
}

function evalFileOf(record) {
  return normalizeEvalFile(record.experiment?.evalFile ?? record.evalFilePath ?? "");
}

function slotKey(record) {
  return record.shardKey || "";
}

function isRetryableExecutorFailure(record) {
  const error = typeof record?.error === "string" ? record.error.trim() : "";
  return (
    record?.type === "trial-result" &&
    record.status === "error" &&
    TRANSIENT_EXECUTOR_ERROR_PATTERNS.some((pattern) => pattern.test(error)) &&
    Boolean(evalFileOf(record)) &&
    Boolean(slotKey(record))
  );
}

function findRetryGroups(runDir) {
  const groups = [];
  for (const entry of readdirSync(runDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !REQUIRED_VARIANTS.has(entry.name)) continue;
    const resultsFile = join(runDir, entry.name, "results.jsonl");
    if (!existsSync(resultsFile)) continue;

    const records = loadJsonl(resultsFile);
    const evalFiles = new Set(
      records.filter(isRetryableExecutorFailure).map((record) => evalFileOf(record)),
    );
    for (const evalFile of [...evalFiles].sort()) {
      groups.push({ variant: entry.name, evalFile, resultsFile });
    }
  }
  return groups.sort(
    (left, right) =>
      left.variant.localeCompare(right.variant) ||
      left.evalFile.localeCompare(right.evalFile),
  );
}

function countSlotKeys(records, evalFile) {
  const counts = new Map();
  for (const record of records) {
    if (evalFileOf(record) !== evalFile || !slotKey(record)) continue;
    counts.set(slotKey(record), (counts.get(slotKey(record)) ?? 0) + 1);
  }
  return counts;
}

function mergeRetryRecords(originalRecords, retryRecords, evalFile, retryAttempt = 2) {
  const normalizedEvalFile = normalizeEvalFile(evalFile);
  const originalCounts = countSlotKeys(originalRecords, normalizedEvalFile);
  const retryCounts = countSlotKeys(retryRecords, normalizedEvalFile);
  const successfulRetries = new Map();
  for (const record of retryRecords) {
    const key = slotKey(record);
    if (
      record?.type === "trial-result" &&
      record.status === "success" &&
      evalFileOf(record) === normalizedEvalFile &&
      retryCounts.get(key) === 1
    ) {
      successfulRetries.set(key, record);
    }
  }
  const recovered = [];
  const records = originalRecords.map((record) => {
    const key = slotKey(record);
    if (
      !isRetryableExecutorFailure(record) ||
      evalFileOf(record) !== normalizedEvalFile ||
      originalCounts.get(key) !== 1
    ) {
      return record;
    }
    const replacement = successfulRetries.get(key);
    if (!replacement) return record;

    recovered.push(key);
    return {
      ...replacement,
      experiment: record.experiment ?? replacement.experiment,
      evalFilePath: record.evalFilePath ?? replacement.evalFilePath,
      executorRetry: {
        attempt: retryAttempt,
        retryRunId: replacement.experiment?.runId ?? null,
        recoveredFrom: {
          status: record.status,
          error: record.error,
          durationMs: record.durationMs,
        },
      },
    };
  });
  return { records, recovered };
}

function newestDirectory(root) {
  if (!existsSync(root)) return null;
  const directories = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const path = join(root, entry.name);
      return { path, mtimeMs: statSync(path).mtimeMs };
    })
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  return directories[0]?.path ?? null;
}

function runRetry(group, index, retryAttempt, config) {
  const attemptParent = join(
    config.retryOutputDir,
    `${index + 1}-${group.variant}-${basename(group.evalFile, ".yaml")}`,
    `attempt-${retryAttempt}`,
  );
  mkdirSync(attemptParent, { recursive: true });
  const attemptRoot = mkdtempSync(join(attemptParent, "run-"));

  const { bin, prefix } = splitVallyCommand(config.vally);
  const args = [
    ...prefix,
    "experiment",
    "run",
    config.experimentFile,
    "--variant",
    group.variant,
    "--eval-filter",
    group.evalFile,
    "--output-dir",
    attemptRoot,
    "--workers",
    String(config.workers),
  ];

  let exitCode = 0;
  try {
    execFileSync(bin, args, { stdio: "inherit" });
  } catch (error) {
    exitCode = Number.isInteger(error?.status) ? error.status : 1;
    console.warn(
      `Executor retry for ${group.variant}/${group.evalFile} exited ${exitCode}; ` +
        "completed retry records will still be inspected.",
    );
  }

  const retryRunDir = newestDirectory(attemptRoot);
  const retryResultsFile = retryRunDir
    ? join(retryRunDir, group.variant, "results.jsonl")
    : "";
  const retryRecords = existsSync(retryResultsFile) ? loadJsonl(retryResultsFile) : [];
  const originalRecords = loadJsonl(group.resultsFile);
  const retryableSlots = originalRecords
    .filter(
      (record) =>
        isRetryableExecutorFailure(record) && evalFileOf(record) === group.evalFile,
    )
    .map(slotKey);
  const { records, recovered } = mergeRetryRecords(
    originalRecords,
    retryRecords,
    group.evalFile,
    retryAttempt,
  );
  const mergedFile = `${group.resultsFile}.${process.pid}.tmp`;
  writeFileSync(mergedFile, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  renameSync(mergedFile, group.resultsFile);

  return {
    variant: group.variant,
    evalFile: group.evalFile,
    retryAttempt,
    attemptedSlots: retryableSlots,
    recoveredSlots: recovered,
    unresolvedSlots: retryableSlots.filter((key) => !recovered.includes(key)),
    retryExitCode: exitCode,
  };
}

function writeSummary(summary, path) {
  const temporary = `${path}.${process.pid}.tmp`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(temporary, `${JSON.stringify(summary, null, 2)}\n`);
  renameSync(temporary, path);
}

function countPendingSlots(group) {
  return loadJsonl(group.resultsFile).filter(
    (record) => isRetryableExecutorFailure(record) && evalFileOf(record) === group.evalFile,
  ).length;
}

function countTrialSlots(resultsFile, evalFile) {
  return loadJsonl(resultsFile).filter(
    (record) =>
      record?.type === "trial-result" &&
      (evalFile === undefined || evalFileOf(record) === evalFile),
  ).length;
}

/**
 * Select whole evals within the group budget. A comparison needs both arms,
 * so retrying one arm of an eval whose other arm also failed recovers nothing.
 */
function selectRetryGroups(groups, maxGroups) {
  const byEval = new Map();
  for (const group of groups) {
    if (!byEval.has(group.evalFile)) byEval.set(group.evalFile, []);
    byEval.get(group.evalFile).push(group);
  }
  const buckets = [...byEval.entries()].map(([evalFile, members]) => ({
    evalFile,
    members,
    pendingSlotCount: members.reduce((sum, group) => sum + group.pendingSlotCount, 0),
    trialSlotCount: members.reduce((sum, group) => sum + group.trialSlotCount, 0),
  }));
  buckets.sort(
    (left, right) =>
      right.pendingSlotCount - left.pendingSlotCount ||
      left.trialSlotCount - right.trialSlotCount ||
      left.evalFile.localeCompare(right.evalFile),
  );
  const selected = [];
  const deferred = [];
  for (const bucket of buckets) {
    if (selected.length + bucket.members.length <= maxGroups) {
      selected.push(...bucket.members);
    } else {
      deferred.push(...bucket.members);
    }
  }
  return { selected, deferred };
}

/**
 * Decide whether a retry pass fits the time budget. Stop all passes only when
 * the budget is spent; skip a group whose own last duration no longer fits, so
 * shorter groups can still use the remaining time.
 */
function retryBudgetDecision(elapsedMs, estimateMs, budgetMs) {
  if (budgetMs <= 0) return "run";
  if (elapsedMs >= budgetMs) return "stop";
  if (elapsedMs + estimateMs >= budgetMs) return "skip";
  return "run";
}

function countUnresolvedSlots(groups) {
  return groups.reduce(
    (count, group) =>
      count +
      loadJsonl(group.resultsFile).filter(
        (record) =>
          isRetryableExecutorFailure(record) && evalFileOf(record) === group.evalFile,
      ).length,
    0,
  );
}

function retryExecutorTimeouts(config) {
  const startedAt = Date.now();
  const timeBudgetMs = (config.timeBudgetMinutes ?? 0) * 60_000;
  const maxGroups = config.maxGroups ?? 6;
  const systemicSlotRatio = config.systemicSlotRatio ?? 0.5;
  const groups = findRetryGroups(config.experimentDir).map((group, index) => ({
    ...group,
    index,
    pendingSlotCount: countPendingSlots(group),
    trialSlotCount: countTrialSlots(group.resultsFile, group.evalFile),
  }));
  const plannedSlotCount = groups.reduce((count, group) => count + group.pendingSlotCount, 0);
  const totalSlotCount = [...REQUIRED_VARIANTS].reduce((count, variant) => {
    const resultsFile = join(config.experimentDir, variant, "results.jsonl");
    return count + (existsSync(resultsFile) ? countTrialSlots(resultsFile) : 0);
  }, 0);
  const summary = {
    schemaVersion: 1,
    maxGroups,
    maxAttemptsPerGroup: config.maxAttemptsPerGroup,
    systemicSlotRatio,
    timeBudgetMinutes: config.timeBudgetMinutes ?? 0,
    plannedGroupCount: groups.length,
    plannedSlotCount,
    totalSlotCount,
    selectedGroupCount: 0,
    deferredGroups: [],
    attemptedGroupCount: 0,
    attemptedRetryCount: 0,
    recoveredSlotCount: 0,
    unresolvedSlotCount: plannedSlotCount,
    skippedReason: null,
    timeBudgetExhausted: false,
    activeAttempt: null,
    attempts: [],
  };
  writeSummary(summary, config.summary);

  // A small failure set stays within the group budget and is always retried.
  // Above the budget, only a large share of failed slots indicates an outage.
  if (groups.length > maxGroups && plannedSlotCount > totalSlotCount * systemicSlotRatio) {
    summary.skippedReason =
      `Found ${groups.length} transient executor failure groups with ${plannedSlotCount} of ` +
      `${totalSlotCount} slots failed, above the systemic share of ${systemicSlotRatio}; ` +
      "treating this as a systemic failure.";
    console.warn(summary.skippedReason);
  } else {
    const { selected, deferred } = selectRetryGroups(groups, maxGroups);
    summary.selectedGroupCount = selected.length;
    summary.deferredGroups = deferred.map((group) => ({
      variant: group.variant,
      evalFile: group.evalFile,
      pendingSlotCount: group.pendingSlotCount,
      reason: `group budget of ${maxGroups} reached`,
    }));
    if (deferred.length > 0) {
      console.warn(
        `Found ${groups.length} transient executor failure groups; retrying ` +
          `${selected.length} within the budget of ${maxGroups} and leaving ` +
          `${deferred.length} unresolved.`,
      );
    }
    writeSummary(summary, config.summary);

    // Run every first pass before any second pass: a first pass recovers the
    // most slots per minute when the time budget is tight.
    const attemptedGroups = new Set();
    const lastDurationMs = new Map();
    passes: for (
      let retryAttempt = 2;
      retryAttempt < 2 + config.maxAttemptsPerGroup;
      retryAttempt++
    ) {
      for (const group of selected) {
        const pendingSlots = loadJsonl(group.resultsFile)
          .filter(
            (record) =>
              isRetryableExecutorFailure(record) &&
              evalFileOf(record) === group.evalFile,
          )
          .map(slotKey);
        if (pendingSlots.length === 0) continue;

        const decision = retryBudgetDecision(
          Date.now() - startedAt,
          lastDurationMs.get(group) ?? 0,
          timeBudgetMs,
        );
        if (decision !== "run") {
          summary.timeBudgetExhausted = true;
          if (decision === "stop") {
            console.warn(
              `Executor retry time budget of ${config.timeBudgetMinutes} minutes reached; ` +
                "remaining slots stay unresolved.",
            );
            break passes;
          }
          console.warn(
            `Skipping ${group.variant}/${group.evalFile} attempt ${retryAttempt}: ` +
              "its last duration does not fit the remaining time budget.",
          );
          continue;
        }

        if (!attemptedGroups.has(group)) {
          summary.attemptedGroupCount++;
          attemptedGroups.add(group);
        }
        summary.activeAttempt = {
          variant: group.variant,
          evalFile: group.evalFile,
          retryAttempt,
          attemptedSlots: pendingSlots,
        };
        summary.attemptedRetryCount++;
        writeSummary(summary, config.summary);
        console.log(
          `Retrying transient executor failure for ${group.variant}/${group.evalFile} ` +
            `(attempt ${retryAttempt})`,
        );
        const attemptStartedAt = Date.now();
        const attempt = runRetry(group, group.index, retryAttempt, config);
        lastDurationMs.set(group, Date.now() - attemptStartedAt);
        summary.attempts.push(attempt);
        summary.recoveredSlotCount += attempt.recoveredSlots.length;
        summary.unresolvedSlotCount = countUnresolvedSlots(groups);
        summary.activeAttempt = null;
        writeSummary(summary, config.summary);
      }
    }
  }

  summary.activeAttempt = null;
  writeSummary(summary, config.summary);
  console.log(
    `Executor transient recovery: ${summary.recoveredSlotCount} recovered, ` +
      `${summary.unresolvedSlotCount} unresolved`,
  );
  return summary;
}

if (isMain) {
  try {
    const workers = Number(opts.workers);
    const maxGroups = Number(opts["max-groups"]);
    const maxAttemptsPerGroup = Number(opts["max-attempts-per-group"]);
    const systemicSlotRatio = Number(opts["systemic-slot-ratio"]);
    const timeBudgetMinutes = Number(opts["time-budget-minutes"]);
    if (!Number.isInteger(workers) || workers < 1) {
      throw new Error("--workers must be a positive integer");
    }
    if (!Number.isInteger(maxGroups) || maxGroups < 1) {
      throw new Error("--max-groups must be a positive integer");
    }
    if (!Number.isInteger(maxAttemptsPerGroup) || maxAttemptsPerGroup < 1) {
      throw new Error("--max-attempts-per-group must be a positive integer");
    }
    if (!Number.isFinite(systemicSlotRatio) || systemicSlotRatio <= 0 || systemicSlotRatio > 1) {
      throw new Error("--systemic-slot-ratio must be greater than 0 and at most 1");
    }
    if (!Number.isFinite(timeBudgetMinutes) || timeBudgetMinutes < 0) {
      throw new Error("--time-budget-minutes must be zero or a positive number");
    }
    retryExecutorTimeouts({
      experimentFile: resolve(opts["experiment-file"]),
      experimentDir: resolve(opts["experiment-dir"]),
      retryOutputDir: resolve(opts["retry-output-dir"]),
      summary: resolve(opts.summary),
      vally: opts.vally,
      workers,
      maxGroups,
      maxAttemptsPerGroup,
      systemicSlotRatio,
      timeBudgetMinutes,
    });
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

export {
  findRetryGroups,
  isRetryableExecutorFailure,
  mergeRetryRecords,
  retryBudgetDecision,
  retryExecutorTimeouts,
  selectRetryGroups,
};
