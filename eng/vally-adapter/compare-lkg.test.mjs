import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compareLkg, formatLkg } from "./compare-lkg.mjs";

const skill = {
  plugin: "demo", skillName: "target", skillKind: "skill", model: "executor", judgeModel: "judge",
  state: "VALID_PASS", netWin: 0.22, conclusive: true, underpowered: false,
};
const history = (commit, netWin, date, entry = {}, result = {}) => ({
  commit: { id: commit }, date, model: skill.model, judgeModel: skill.judgeModel,
  skills: [{
    skill: "target", timedOut: false, hadRecovery: false,
    preference: { netWin, conclusive: true, underpowered: false }, ...result,
  }],
  ...entry,
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "compare-lkg-"));
  const previous = process.cwd();
  process.chdir(cwd);
  t.after(() => {
    process.chdir(previous);
    rmSync(cwd, { recursive: true, force: true });
  });
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  function write(path, data) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
  }
  function commit(message) {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=.", "commit", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  git("init", "-q");
  write("tests/demo/target/eval.yaml", "original");
  const baseline = commit("main baseline");
  write("skill.md", "updated");
  const head = commit("PR");
  git("switch", "--quiet", "--orphan", "dashboard");

  function publish(entries) {
    write("data/demo.json", { entries: { SkillValue: entries } });
    commit("published dashboard history");
  }

  return { write, commit, git, publish, options: { base: baseline, head, dashboardRef: "dashboard" } };
}

test("chooses the newest clean matching main result and blocks only beyond 15 pp", (t) => {
  const { options, publish } = fixture(t);
  publish([
    history(options.base, 0.40, 2),
    history(options.base, 0.90, 6, {}, { timedOut: true }),
    history(options.base, 0.90, 5, {}, { hadRecovery: true }),
    history(options.base, 0.90, 5, {}, { hadRecovery: undefined }),
    history(options.base, 0.90, 4, { judgeModel: "other" }),
    history(options.head, 0.90, 3),
    history(options.base, 0.30, 1),
  ]);
  const rows = compareLkg([skill, { ...skill, netWin: 0.25 }], options);
  assert.deepEqual(rows.map(({ baseline, regressed }) => [baseline, regressed]), [[0.40, true], [0.40, false]]);
  assert.match(formatLkg(rows), /22\.0%.*40\.0%.*-18\.0 pp.*Regression/);
});

test("skips missing, unusable, and changed evals without marking a regression", (t) => {
  const { options, write, git, commit, publish } = fixture(t);
  publish([history(options.base, 0.9, 1)]);
  const rows = compareLkg([
    { ...skill, skillName: "new" },
    { ...skill, judgeModel: "other" },
    { ...skill, underpowered: true },
    { ...skill, executionContext: { executorRecovered: true } },
    { ...skill, skillKind: "agent" },
  ], options);
  assert.deepEqual(rows.map((row) => row.reason), [
    "No dashboard baseline (new skill or no retained history)",
    "No clean dashboard baseline for this executor/judge pair",
    "PR result is not clean, conclusive evidence",
    "PR result is not clean, conclusive evidence",
  ]);

  git("switch", "--quiet", "--detach", options.head);
  write("tests/demo/target/fixture.txt", "changed");
  const changedHead = commit("changed measurement");
  assert.equal(compareLkg([skill], { ...options, head: changedHead })[0].reason, "Eval inputs changed in this PR");
  assert.equal(compareLkg([skill], { ...options, base: changedHead, head: changedHead })[0].reason,
    "Eval inputs differ from the dashboard baseline");
});

test("shared fixture changes skip both PR and historical comparisons", (t) => {
  const { options, write, git, commit, publish } = fixture(t);
  publish([history(options.base, 0.90, 1)]);
  git("switch", "--quiet", "--detach", options.head);
  write("tests/shared/sibling/fixtures/input.txt", "updated shared fixture");
  const newHead = commit("changed a fixture outside the target directory");
  assert.equal(compareLkg([skill], { ...options, head: newHead })[0].reason,
    "Shared eval inputs may have changed in this PR");
  assert.equal(compareLkg([skill], { ...options, base: newHead, head: newHead })[0].reason,
    "Shared eval inputs may differ from the dashboard baseline");
});

test("consolidation gates full evals but skips canary artifacts from the same skill", (t) => {
  const { options, write, publish } = fixture(t);
  publish([history(options.base, 0.40, 1)]);
  const result = {
    model: skill.model, judgeModel: skill.judgeModel,
    verdicts: [{ ...skill, plugin: undefined, model: undefined, judgeModel: undefined }],
  };
  write("artifacts/vally-results-demo-canary/demo/target/results.json", result);
  const script = fileURLToPath(new URL("./consolidate.mjs", import.meta.url));
  const args = [
    script, "--format", "lkg", "--root", "artifacts",
    "--base", options.base, "--commit", options.head, "--dashboard-ref", options.dashboardRef,
    "--matrix", JSON.stringify([{ name: "demo-canary", canary_stimuli: ["One scenario"] }, { name: "demo-full" }]),
  ];
  const run = (output) => execFileSync(process.execPath, args, {
    encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: output },
  });
  assert.match(run("canary-output"), /demo\/target.*Infrastructure canary uses a stimulus subset/);
  assert.equal(readFileSync("canary-output", "utf8"), "lkg=clear\n");

  write("artifacts/vally-results-demo-full/demo/target/results.json", result);
  assert.match(run("full-output"), /demo\/target.*executor \/ judge.*Regression/);
  assert.equal(readFileSync("full-output", "utf8"), "lkg=regression\n");
});
