import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  findRetryGroups,
  isRetryableExecutorFailure,
  mergeRetryRecords,
  retryBudgetDecision,
  selectRetryGroups,
} from "./retry-executor-timeouts.mjs";

const evalFile = "tests/dotnet-diag/android-tombstone-symbolication/eval.yaml";
const retryScript = fileURLToPath(
  new URL("./retry-executor-timeouts.mjs", import.meta.url),
);

function record({
  status = "success",
  error,
  shardKey = "slot-1",
  variant = "skilled",
  stimulus = "Scenario",
  runId = "original-run",
} = {}) {
  return {
    type: "trial-result",
    shardKey,
    variant,
    stimulus,
    status,
    error,
    durationMs: 42,
    experiment: { evalFile, runId },
  };
}

function writeJsonl(path, records) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${records.map((item) => JSON.stringify(item)).join("\n")}\n`);
}

test("classifies only recognized transient executor failures as retryable", () => {
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error: "Timeout after 300000ms waiting for session.idle",
      }),
    ),
    true,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error: "Trial failed: Timeout after 300000ms waiting for session.idle",
      }),
    ),
    true,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error:
          "Stimulus 'sample-stimulus' timed out after 300000 ms during turn 1 of 1: " +
          "Timeout after 300000ms waiting for session.idle",
      }),
    ),
    true,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error:
          "Stimulus 'Determine required Android SDK packages for specific .NET version' " +
          "timed out after 120000 ms during turn 1 of 1",
      }),
    ),
    true,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error: "Session disconnected while waiting for a response",
      }),
    ),
    true,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error: "Trial failed: Session disconnected while waiting for a response",
      }),
    ),
    true,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error: "No response was returned. Send your message again to retry.",
      }),
    ),
    false,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error:
          "Stimulus 'sample-stimulus' timed out after 120000 ms during turn 1 of 1: " +
          "No response was returned. Send your message again to retry.",
      }),
    ),
    false,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({ status: "error", error: "401 Unauthorized" }),
    ),
    false,
  );
  assert.equal(
    isRetryableExecutorFailure(
      record({
        status: "error",
        error: "Timeout after 300000ms waiting for session.idle",
        shardKey: "",
      }),
    ),
    false,
  );
  assert.equal(
    isRetryableExecutorFailure({
      ...record({
        status: "error",
        error: "Timeout after 300000ms waiting for session.idle",
        shardKey: "",
      }),
      itemId: "unstable-fallback",
    }),
    false,
  );
});

test("discovers one retry group per affected eval and variant", () => {
  const root = mkdtempSync(join(tmpdir(), "vally-retry-plan-"));
  try {
    writeJsonl(join(root, "skilled", "results.jsonl"), [
      record({ shardKey: "success" }),
      record({
        status: "error",
        error: "Timeout after 180000ms waiting for session.idle",
        shardKey: "timeout",
      }),
      record({
        status: "error",
        error: "Model unavailable",
        shardKey: "permanent",
      }),
    ]);
    writeJsonl(join(root, "baseline", "results.jsonl"), [record({ variant: "baseline" })]);
    writeJsonl(join(root, "plugin", "results.jsonl"), [
      record({
        variant: "plugin",
        status: "error",
        error: "Session disconnected while waiting for a response",
        shardKey: "plugin-timeout",
      }),
    ]);

    assert.deepEqual(
      findRetryGroups(root).map(({ variant, evalFile: file }) => ({ variant, evalFile: file })),
      [{ variant: "skilled", evalFile }],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("normalizes eval paths before grouping and merging retry records", () => {
  const windowsPath = ".\\tests\\dotnet-diag\\android-tombstone-symbolication\\eval.yaml";
  const timeout = {
    ...record({
      status: "error",
      error: "Timeout after 180000ms waiting for session.idle",
      shardKey: "timeout",
    }),
    experiment: { evalFile: windowsPath },
  };
  const retrySuccess = {
    ...record({ shardKey: "timeout" }),
    experiment: { evalFile: `./${evalFile}` },
  };
  const root = mkdtempSync(join(tmpdir(), "vally-retry-normalize-"));

  try {
    writeJsonl(join(root, "skilled", "results.jsonl"), [timeout]);
    assert.deepEqual(
      findRetryGroups(root).map(({ variant, evalFile: file }) => ({
        variant,
        evalFile: file,
      })),
      [{ variant: "skilled", evalFile }],
    );

    const { records, recovered } = mergeRetryRecords(
      [timeout],
      [retrySuccess],
      `./${evalFile}`,
    );
    assert.deepEqual(recovered, ["timeout"]);
    assert.equal(records[0].status, "success");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("replaces only matching timeout slots with successful retry records", () => {
  const firstSuccess = record({ shardKey: "success", stimulus: "Keep me" });
  const timeout = record({
    status: "error",
    error: "Timeout after 180000ms waiting for session.idle",
    shardKey: "timeout",
    stimulus: "Retry me",
  });
  const permanent = record({
    status: "error",
    error: "Model unavailable",
    shardKey: "permanent",
  });
  const retryRecords = [
    record({ shardKey: "success", stimulus: "Changed by retry" }),
    record({ shardKey: "timeout", stimulus: "Retry me" }),
    record({ shardKey: "unexpected" }),
  ];

  const { records, recovered } = mergeRetryRecords(
    [firstSuccess, timeout, permanent],
    retryRecords,
    evalFile,
  );

  assert.deepEqual(recovered, ["timeout"]);
  assert.strictEqual(records[0], firstSuccess);
  assert.equal(records[1].status, "success");
  assert.equal(records[1].executorRetry.attempt, 2);
  assert.equal(
    records[1].executorRetry.recoveredFrom.error,
    "Timeout after 180000ms waiting for session.idle",
  );
  assert.strictEqual(records[2], permanent);
});

test("preserves original experiment provenance when a retry succeeds", () => {
  const timeout = record({
    status: "error",
    error: "Timeout after 180000ms waiting for session.idle",
    shardKey: "timeout",
    runId: "original-run",
  });
  timeout.experiment.name = "original-experiment";
  const retrySuccess = record({ shardKey: "timeout", runId: "retry-run" });
  retrySuccess.experiment.name = "retry-experiment";

  const { records, recovered } = mergeRetryRecords(
    [timeout],
    [retrySuccess],
    evalFile,
  );

  assert.deepEqual(recovered, ["timeout"]);
  assert.deepEqual(records[0].experiment, timeout.experiment);
  assert.equal(records[0].executorRetry.retryRunId, "retry-run");
});

test("falls back to retry provenance for legacy evalFilePath records", () => {
  const timeout = {
    ...record({
      status: "error",
      error: "Timeout after 180000ms waiting for session.idle",
      shardKey: "timeout",
    }),
    evalFilePath: `./${evalFile}`,
  };
  delete timeout.experiment;
  const retrySuccess = record({ shardKey: "timeout", runId: "retry-run" });

  const { records, recovered } = mergeRetryRecords(
    [timeout],
    [retrySuccess],
    evalFile,
  );

  assert.deepEqual(recovered, ["timeout"]);
  assert.equal(records[0].experiment.runId, "retry-run");
  assert.equal(records[0].evalFilePath, `./${evalFile}`);
  assert.equal(records[0].executorRetry.retryRunId, "retry-run");
});

test("keeps an original timeout when its retry does not succeed", () => {
  const timeout = record({
    status: "error",
    error: "Timeout after 180000ms waiting for session.idle",
    shardKey: "timeout",
  });
  const retryError = record({
    status: "error",
    error: "Timeout after 180000ms waiting for session.idle",
    shardKey: "timeout",
  });

  const { records, recovered } = mergeRetryRecords(
    [timeout],
    [retryError],
    evalFile,
  );
  assert.deepEqual(recovered, []);
  assert.strictEqual(records[0], timeout);
});

test("does not use itemId when a retry record has no shardKey", () => {
  const timeout = {
    ...record({
      status: "error",
      error: "Timeout after 180000ms waiting for session.idle",
      shardKey: "timeout",
    }),
    itemId: "shared-item",
  };
  const retrySuccess = {
    ...record({ shardKey: "" }),
    itemId: "shared-item",
  };

  const { records, recovered } = mergeRetryRecords(
    [timeout],
    [retrySuccess],
    evalFile,
  );
  assert.deepEqual(recovered, []);
  assert.strictEqual(records[0], timeout);
});

test("never replaces a timeout from another eval with the same slot key", () => {
  const otherEval = "tests/dotnet-diag/apple-crash-symbolication/eval.yaml";
  const timeoutFor = (file) => ({
    ...record({
      status: "error",
      error: "Timeout after 180000ms waiting for session.idle",
      shardKey: "shared-slot",
    }),
    experiment: { evalFile: file },
  });
  const retrySuccess = record({ shardKey: "shared-slot" });

  const originals = [timeoutFor(evalFile), timeoutFor(otherEval)];
  const { records, recovered } = mergeRetryRecords(
    originals,
    [retrySuccess],
    evalFile,
  );

  assert.deepEqual(recovered, ["shared-slot"]);
  assert.equal(records[0].status, "success");
  assert.strictEqual(records[1], originals[1]);
  assert.equal(records[1].experiment.evalFile, otherEval);
});

test("keeps ambiguous duplicate slots unresolved", () => {
  const timeout = record({
    status: "error",
    error: "Timeout after 180000ms waiting for session.idle",
    shardKey: "duplicate",
  });
  const retrySuccess = record({ shardKey: "duplicate" });

  const originalDuplicate = mergeRetryRecords(
    [timeout, { ...timeout }],
    [retrySuccess],
    evalFile,
  );
  assert.deepEqual(originalDuplicate.recovered, []);
  assert.strictEqual(originalDuplicate.records[0], timeout);

  const retryDuplicate = mergeRetryRecords(
    [timeout],
    [retrySuccess, { ...retrySuccess }],
    evalFile,
  );
  assert.deepEqual(retryDuplicate.recovered, []);
  assert.strictEqual(retryDuplicate.records[0], timeout);
});

test("CLI recovers one SDK session disconnect and preserves successful slots", () => {
  const root = mkdtempSync(join(tmpdir(), "vally-retry-cli-"));
  try {
    const runDir = join(root, "run");
    const retryRoot = join(root, "retry");
    const summaryPath = join(root, "executor-retry-summary.json");
    const resultsFile = join(runDir, "skilled", "results.jsonl");
    const firstSuccess = record({ shardKey: "success", stimulus: "Keep me" });
    const disconnected = record({
      status: "error",
      error: "Session disconnected while waiting for a response",
      shardKey: "disconnected",
      stimulus: "Retry me",
    });
    writeJsonl(resultsFile, [firstSuccess, disconnected]);

    const fakeVally = join(root, "fake-vally.mjs");
    writeFileSync(
      fakeVally,
      `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args[0] !== "experiment" || args[1] !== "run") process.exit(2);
const value = (name) => args[args.indexOf(name) + 1];
const variant = value("--variant");
const output = join(value("--output-dir"), "retry-run", variant, "results.jsonl");
mkdirSync(join(value("--output-dir"), "retry-run", variant), { recursive: true });
const evalFile = value("--eval-filter");
const records = [
  ${JSON.stringify(record({ shardKey: "success", stimulus: "Changed by retry" }))},
  ${JSON.stringify(record({ shardKey: "disconnected", stimulus: "Retry me" }))}
].map((record) => ({ ...record, experiment: { evalFile, runId: "retry-run" } }));
writeFileSync(output, records.map(JSON.stringify).join("\\n") + "\\n");
`,
    );

    const result = spawnSync(
      process.execPath,
      [
        retryScript,
        "--experiment-file",
        join(root, "experiment.yaml"),
        "--experiment-dir",
        runDir,
        "--retry-output-dir",
        retryRoot,
        "--summary",
        summaryPath,
        "--vally",
        `"${process.execPath}" "${fakeVally}"`,
      ],
      { encoding: "utf8" },
    );

    assert.equal(result.status, 0, result.stderr);
    const merged = readFileSync(resultsFile, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(merged[0].stimulus, "Keep me");
    assert.equal(merged[1].status, "success");
    assert.equal(
      merged[1].executorRetry.recoveredFrom.error,
      "Session disconnected while waiting for a response",
    );
    assert.equal(merged[1].experiment.runId, "original-run");
    assert.equal(merged[1].executorRetry.attempt, 2);
    assert.equal(merged[1].executorRetry.retryRunId, "retry-run");
    const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
    assert.equal(summary.attemptedGroupCount, 1);
    assert.equal(summary.recoveredSlotCount, 1);
    assert.equal(summary.unresolvedSlotCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI retries only the still-timed-out slot on one bounded second pass", () => {
  const root = mkdtempSync(join(tmpdir(), "vally-retry-second-pass-"));
  try {
    const runDir = join(root, "run");
    const retryRoot = join(root, "retry");
    const summaryPath = join(root, "executor-retry-summary.json");
    const counterPath = join(root, "attempt-count.txt");
    const resultsFile = join(runDir, "baseline", "results.jsonl");
    const firstSuccess = record({
      shardKey: "success",
      variant: "baseline",
      stimulus: "Keep me",
    });
    const timeout = record({
      status: "error",
      error: "Timeout after 300000ms waiting for session.idle",
      shardKey: "timeout",
      variant: "baseline",
      stimulus: "Retry me",
    });
    writeJsonl(resultsFile, [firstSuccess, timeout]);

    const fakeVally = join(root, "fake-vally.mjs");
    writeFileSync(
      fakeVally,
      `import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const count = existsSync(${JSON.stringify(counterPath)})
  ? Number(readFileSync(${JSON.stringify(counterPath)}, "utf8")) + 1
  : 1;
writeFileSync(${JSON.stringify(counterPath)}, String(count));
const variant = value("--variant");
const output = join(value("--output-dir"), "retry-run", variant, "results.jsonl");
mkdirSync(join(value("--output-dir"), "retry-run", variant), { recursive: true });
const evalFile = value("--eval-filter");
const retryRecord = ${JSON.stringify(timeout)};
retryRecord.status = count === 1 ? "error" : "success";
retryRecord.error = count === 1
  ? "Timeout after 300000ms waiting for session.idle"
  : undefined;
retryRecord.experiment = { evalFile, runId: "retry-run-" + count };
writeFileSync(output, JSON.stringify(retryRecord) + "\\n");
process.exit(count === 1 ? 1 : 0);
`,
    );

    const result = spawnSync(
      process.execPath,
      [
        retryScript,
        "--experiment-file",
        join(root, "experiment.yaml"),
        "--experiment-dir",
        runDir,
        "--retry-output-dir",
        retryRoot,
        "--summary",
        summaryPath,
        "--vally",
        `"${process.execPath}" "${fakeVally}"`,
        "--max-attempts-per-group",
        "2",
      ],
      { encoding: "utf8" },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(counterPath, "utf8"), "2");
    const merged = readFileSync(resultsFile, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(merged[0].stimulus, "Keep me");
    assert.equal(merged[1].status, "success");
    assert.equal(merged[1].executorRetry.attempt, 3);
    assert.equal(merged[1].executorRetry.retryRunId, "retry-run-2");

    const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
    assert.equal(summary.maxAttemptsPerGroup, 2);
    assert.equal(summary.attemptedGroupCount, 1);
    assert.equal(summary.attemptedRetryCount, 2);
    assert.equal(summary.recoveredSlotCount, 1);
    assert.equal(summary.unresolvedSlotCount, 0);
    assert.equal(summary.attempts.length, 2);
    assert.deepEqual(summary.attempts[0].unresolvedSlots, ["timeout"]);
    assert.deepEqual(summary.attempts[1].recoveredSlots, ["timeout"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI stops after the bounded second pass when the timeout persists", () => {
  const root = mkdtempSync(join(tmpdir(), "vally-retry-persistent-"));
  try {
    const runDir = join(root, "run");
    const retryRoot = join(root, "retry");
    const summaryPath = join(root, "executor-retry-summary.json");
    const counterPath = join(root, "attempt-count.txt");
    const resultsFile = join(runDir, "skilled", "results.jsonl");
    const timeout = record({
      status: "error",
      error: "Timeout after 300000ms waiting for session.idle",
      shardKey: "persistent-timeout",
      stimulus: "Still stuck",
    });
    writeJsonl(resultsFile, [timeout]);

    const fakeVally = join(root, "fake-vally.mjs");
    writeFileSync(
      fakeVally,
      `import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const count = existsSync(${JSON.stringify(counterPath)})
  ? Number(readFileSync(${JSON.stringify(counterPath)}, "utf8")) + 1
  : 1;
writeFileSync(${JSON.stringify(counterPath)}, String(count));
const variant = value("--variant");
const output = join(value("--output-dir"), "retry-run", variant, "results.jsonl");
mkdirSync(join(value("--output-dir"), "retry-run", variant), { recursive: true });
const retryRecord = ${JSON.stringify(timeout)};
retryRecord.experiment = { evalFile: value("--eval-filter"), runId: "retry-run-" + count };
writeFileSync(output, JSON.stringify(retryRecord) + "\\n");
process.exit(1);
`,
    );

    const result = spawnSync(
      process.execPath,
      [
        retryScript,
        "--experiment-file",
        join(root, "experiment.yaml"),
        "--experiment-dir",
        runDir,
        "--retry-output-dir",
        retryRoot,
        "--summary",
        summaryPath,
        "--vally",
        `"${process.execPath}" "${fakeVally}"`,
        "--max-attempts-per-group",
        "2",
      ],
      { encoding: "utf8" },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(counterPath, "utf8"), "2");
    const merged = readFileSync(resultsFile, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(merged[0].status, "error");
    assert.equal(merged[0].executorRetry, undefined);

    const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
    assert.equal(summary.attemptedRetryCount, 2);
    assert.equal(summary.recoveredSlotCount, 0);
    assert.equal(summary.unresolvedSlotCount, 1);
    assert.equal(summary.attempts.length, 2);
    assert.ok(summary.attempts.every((attempt) =>
      attempt.unresolvedSlots.includes("persistent-timeout")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI never reuses stale retry output when the current invocation produces nothing", () => {
  const root = mkdtempSync(join(tmpdir(), "vally-retry-stale-output-"));
  try {
    const runDir = join(root, "run");
    const retryRoot = join(root, "retry");
    const summaryPath = join(root, "executor-retry-summary.json");
    const resultsFile = join(runDir, "baseline", "results.jsonl");
    const timeout = record({
      status: "error",
      error: "Timeout after 300000ms waiting for session.idle",
      shardKey: "timeout",
      variant: "baseline",
      stimulus: "Retry me",
    });
    writeJsonl(resultsFile, [timeout]);

    const staleResults = join(
      retryRoot,
      "1-baseline-eval",
      "attempt-2",
      "stale-run",
      "baseline",
      "results.jsonl",
    );
    writeJsonl(staleResults, [
      record({
        shardKey: "timeout",
        variant: "baseline",
        stimulus: "Retry me",
        runId: "stale-run",
      }),
    ]);

    const fakeVally = join(root, "fake-vally.mjs");
    writeFileSync(fakeVally, "process.exit(1);\n");

    const result = spawnSync(
      process.execPath,
      [
        retryScript,
        "--experiment-file",
        join(root, "experiment.yaml"),
        "--experiment-dir",
        runDir,
        "--retry-output-dir",
        retryRoot,
        "--summary",
        summaryPath,
        "--vally",
        `"${process.execPath}" "${fakeVally}"`,
        "--max-attempts-per-group",
        "1",
      ],
      { encoding: "utf8" },
    );

    assert.equal(result.status, 0, result.stderr);
    const merged = readFileSync(resultsFile, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(merged[0].status, "error");
    assert.equal(merged[0].executorRetry, undefined);

    const summary = JSON.parse(readFileSync(summaryPath, "utf8"));
    assert.equal(summary.recoveredSlotCount, 0);
    assert.equal(summary.unresolvedSlotCount, 1);
    assert.deepEqual(summary.attempts[0].recoveredSlots, []);
    assert.deepEqual(summary.attempts[0].unresolvedSlots, ["timeout"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("selects whole evals by failed slots within the group budget", () => {
  const group = (variant, evalFile, pendingSlotCount, trialSlotCount) => ({
    variant,
    evalFile,
    pendingSlotCount,
    trialSlotCount,
  });
  const groups = [
    group("baseline", "a.yaml", 1, 10),
    group("skilled", "a.yaml", 1, 10),
    group("baseline", "b.yaml", 4, 20),
    group("skilled", "c.yaml", 2, 30),
    group("skilled", "d.yaml", 2, 5),
  ];

  const { selected, deferred } = selectRetryGroups(groups, 3);

  assert.deepEqual(
    selected.map((item) => `${item.variant}/${item.evalFile}`),
    ["baseline/b.yaml", "skilled/d.yaml", "skilled/c.yaml"],
  );
  assert.deepEqual(
    deferred.map((item) => `${item.variant}/${item.evalFile}`),
    ["baseline/a.yaml", "skilled/a.yaml"],
  );
});

function writeSucceedingFakeVally(path, logPath) {
  writeFileSync(
    path,
    `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const value = (name) => args[args.indexOf(name) + 1];
const variant = value("--variant");
const evalFile = value("--eval-filter");
appendFileSync(${JSON.stringify(logPath)}, variant + "/" + evalFile + "\\n");
const runDir = join(value("--output-dir"), "retry-run", variant);
mkdirSync(runDir, { recursive: true });
const original = readFileSync(join(process.env.TEST_RUN_DIR, variant, "results.jsonl"), "utf8")
  .trim().split("\\n").map(JSON.parse)
  .filter((record) => record.experiment.evalFile === evalFile)
  .map((record) => ({ ...record, status: "success", error: undefined,
    experiment: { evalFile, runId: "retry-run" } }));
writeFileSync(join(runDir, "results.jsonl"), original.map(JSON.stringify).join("\\n") + "\\n");
`,
  );
}

function writeMultiEvalRun(runDir, failedEvalCount, healthySlotsPerEval) {
  const records = [];
  for (let evalIndex = 0; evalIndex < 4; evalIndex++) {
    const evalPath = `tests/plugin/eval-${evalIndex}/eval.yaml`;
    const failed = evalIndex < failedEvalCount;
    for (let slot = 0; slot < healthySlotsPerEval + 1; slot++) {
      records.push({
        ...record({
          status: failed && slot === 0 ? "error" : "success",
          error: failed && slot === 0
            ? "Session disconnected while waiting for a response"
            : undefined,
          shardKey: `eval-${evalIndex}-slot-${slot}`,
        }),
        experiment: { evalFile: evalPath, runId: "original-run" },
      });
    }
  }
  writeJsonl(join(runDir, "skilled", "results.jsonl"), records);
}

function runRetryCli(root, runDir, extraArgs) {
  return spawnSync(
    process.execPath,
    [
      retryScript,
      "--experiment-file",
      join(root, "experiment.yaml"),
      "--experiment-dir",
      runDir,
      "--retry-output-dir",
      join(root, "retry"),
      "--summary",
      join(root, "summary.json"),
      "--vally",
      `"${process.execPath}" "${join(root, "fake-vally.mjs")}"`,
      ...extraArgs,
    ],
    { encoding: "utf8", env: { ...process.env, TEST_RUN_DIR: runDir } },
  );
}

test("CLI recovers groups within the budget instead of skipping all of them", () => {
  const root = mkdtempSync(join(tmpdir(), "vally-retry-budget-"));
  try {
    const runDir = join(root, "run");
    const logPath = join(root, "calls.log");
    writeMultiEvalRun(runDir, 4, 4);
    writeSucceedingFakeVally(join(root, "fake-vally.mjs"), logPath);

    const result = runRetryCli(root, runDir, ["--max-groups", "2"]);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(logPath, "utf8").trim().split("\n").length, 2);
    const summary = JSON.parse(readFileSync(join(root, "summary.json"), "utf8"));
    assert.equal(summary.skippedReason, null);
    assert.equal(summary.plannedGroupCount, 4);
    assert.equal(summary.selectedGroupCount, 2);
    assert.equal(summary.deferredGroups.length, 2);
    assert.equal(summary.recoveredSlotCount, 2);
    assert.equal(summary.unresolvedSlotCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI skips recovery as systemic only above the group budget and failed share", () => {
  const root = mkdtempSync(join(tmpdir(), "vally-retry-systemic-"));
  try {
    const runDir = join(root, "run");
    const logPath = join(root, "calls.log");
    writeMultiEvalRun(runDir, 4, 0);
    writeSucceedingFakeVally(join(root, "fake-vally.mjs"), logPath);

    const result = runRetryCli(root, runDir, ["--max-groups", "2"]);

    assert.equal(result.status, 0, result.stderr);
    assert.throws(() => readFileSync(logPath, "utf8"));
    const summary = JSON.parse(readFileSync(join(root, "summary.json"), "utf8"));
    assert.match(summary.skippedReason, /systemic/);
    assert.equal(summary.attemptedRetryCount, 0);
    assert.equal(summary.unresolvedSlotCount, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a group that does not fit the budget is skipped, not a stop for all groups", () => {
  const minute = 60_000;
  // A took 25 minutes on its first pass; at minute 26 its second pass does not fit.
  assert.equal(retryBudgetDecision(26 * minute, 25 * minute, 40 * minute), "skip");
  // B took 1 minute and still fits in the remaining 14 minutes.
  assert.equal(retryBudgetDecision(26 * minute, 1 * minute, 40 * minute), "run");
  assert.equal(retryBudgetDecision(40 * minute, 0, 40 * minute), "stop");
  assert.equal(retryBudgetDecision(90 * minute, 90 * minute, 0), "run");
});

test("CLI starts no retry pass after the time budget is spent", () => {
  const root = mkdtempSync(join(tmpdir(), "vally-retry-time-budget-"));
  try {
    const runDir = join(root, "run");
    const logPath = join(root, "calls.log");
    writeMultiEvalRun(runDir, 1, 4);
    writeSucceedingFakeVally(join(root, "fake-vally.mjs"), logPath);

    const result = runRetryCli(root, runDir, ["--time-budget-minutes", "0.000001"]);

    assert.equal(result.status, 0, result.stderr);
    assert.throws(() => readFileSync(logPath, "utf8"));
    const summary = JSON.parse(readFileSync(join(root, "summary.json"), "utf8"));
    assert.equal(summary.timeBudgetExhausted, true);
    assert.equal(summary.attemptedRetryCount, 0);
    assert.equal(summary.unresolvedSlotCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
