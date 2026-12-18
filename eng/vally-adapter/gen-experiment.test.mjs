import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

test("Fusion is applied to all experiment arms without changing reasoning", () => {
  const dir = mkdtempSync(join(tmpdir(), "fusion-experiment-"));
  try {
    const out = join(dir, "experiment.yaml");
    const result = spawnSync(process.execPath, [
      resolve("eng/vally-adapter/gen-experiment.mjs"),
      "--plugin", "dotnet", "--model", "auto",
      "--judge-model", "gpt-6.1-terra", "--auto-tier", "hydrafusion", "--out", out,
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const text = readFileSync(out, "utf8");
    assert.match(text, /overrides:\n  executor:\n    name: copilot-sdk\n    config:\n      autoTier: hydrafusion\n  model: auto\n  judge_model: gpt-6.1-terra/);
    assert.doesNotMatch(text, /reasoning_effort:/);
    assert.match(text, /^  baseline:/m);
    assert.match(text, /^  skilled:/m);
    assert.match(text, /^  plugin:/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Fusion routing fails when the executor tier cannot be injected", () => {
  const dir = mkdtempSync(join(tmpdir(), "fusion-experiment-"));
  try {
    const base = join(dir, "base.yaml");
    const original = readFileSync(resolve("dotnet-skills.experiment.yaml"), "utf8");
    writeFileSync(base, original.replace(/^overrides:\s*$/m, "overrides: # shared defaults"));
    const out = join(dir, "experiment.yaml");
    const result = spawnSync(process.execPath, [
      resolve("eng/vally-adapter/gen-experiment.mjs"),
      "--plugin", "dotnet", "--base", base, "--model", "auto",
      "--auto-tier", "hydrafusion", "--out", out,
    ], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /no bare 'overrides:' line for the Fusion executor tier/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Fusion routing rejects a fixed executor or an unknown tier", () => {
  for (const [model, tier] of [["gpt-6.1-terra", "hydrafusion"], ["auto", "unknown"]]) {
    const result = spawnSync(process.execPath, [
      resolve("eng/vally-adapter/gen-experiment.mjs"),
      "--plugin", "dotnet", "--model", model, "--auto-tier", tier,
    ], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /supports only hydrafusion with --model auto/);
  }
});
