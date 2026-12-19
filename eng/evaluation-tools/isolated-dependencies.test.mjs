import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parse, stringify } from "yaml";
import {
  applyEnvironment, mergeResolvedEnvironments, resolveExperiment, runEval,
} from "@microsoft/vally";
import { MockExecutor } from "@microsoft/vally/executor/mock";
import { absentMarker, stageDependencies } from "../vally-adapter/isolated-dependencies.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const generator = join(repo, "eng", "vally-adapter", "gen-experiment.mjs");
// Keep fixture commands under cmd.exe's 8191-character limit.
process.env.PATH = process.platform === "win32"
  ? [dirname(process.execPath), join(process.env.SystemRoot ?? "C:\\Windows", "System32")].join(delimiter)
  : `${dirname(process.execPath)}${delimiter}${process.env.PATH}`;

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function nodeCommand(code) {
  return `"${process.execPath}" -e "eval(Buffer.from('${Buffer.from(code).toString("base64")}','base64').toString())"`;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "isolated & %PATH% ! ' deps "));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const skills = join(root, "plugins", "demo", "skills");
  for (const skill of ["target", "helper", "other"]) {
    write(join(skills, skill, "SKILL.md"),
      `---\nname: ${skill}\ndescription: Fixture skill.\n---\nReview the input.\n`);
  }
  write(join(skills, "helper", "extensions", "dotnet.md"), "language guidance\n");
  write(join(root, "tests", "demo", "isolated-dependencies.json"), '{"target":["helper"]}');
  for (const skill of ["target", "other"]) {
    const dir = join(root, "tests", "demo", skill);
    write(join(dir, "root.txt"), "root fixture");
    write(join(dir, "child.txt"), "stimulus fixture");
    write(join(dir, "absent.txt"), "absent");
    write(join(dir, "eval.yaml"), stringify({
      name: skill,
      defaults: { executor: "mock", timeout: "1m" },
      environment: {
        files: [{ src: "root.txt", dest: "root.txt" }],
        commandTimeout: "5s",
        commands: [
          nodeCommand(`require('node:assert/strict').equal(require('node:fs').readFileSync('root.txt','utf8'),'root fixture');require('node:fs').appendFileSync('order.txt','${skill}-root\\n')`),
          ...(skill === "target" ? [
            nodeCommand("require('node:fs').appendFileSync('order.txt','second\\n')"),
          ] : []),
        ],
      },
      stimuli: [
        {
          name: "available", prompt: "Review this input.",
          environment: {
            files: [{ src: "child.txt", dest: "child.txt" }],
            commands: [nodeCommand("require('node:fs').appendFileSync('order.txt','stimulus\\n')")],
          },
        },
        {
          name: "absent", prompt: "Review without optional guidance.",
          environment: { files: [{ src: "absent.txt", dest: absentMarker }] },
        },
      ],
    }));
  }
  const base = join(root, "base.yaml");
  write(base, `# Keep this comment.
name: isolation
evals:
  - tests/demo/!(agent.*)/eval.yaml
overrides:
  model: mock
  judge_model: mock
vary:
  - /environment/skills
baseline: baseline
variants:
  baseline:
    environment:
      skills: []
  skilled:
    environment:
      skills:
        - plugins/\${eval.grandparent}/skills/\${eval.parent}
`);
  return { root, skills, base, out: join(root, "generated.yaml") };
}

function generate(f, extra = []) {
  return spawnSync(process.execPath, [
    generator, "--plugin", "demo", "--base", f.base,
    "--content-root", f.root, "--out", f.out, ...extra,
  ], { encoding: "utf8" });
}

async function plans(f) {
  const result = generate(f);
  assert.equal(result.status, 0, result.stderr);
  return (await resolveExperiment(f.out)).plans;
}

function effectiveEnvironment(plan, index = 0) {
  return mergeResolvedEnvironments(
    plan.effectiveSpec.environment ?? {},
    plan.effectiveSpec.stimuli[index].environment ?? {},
  );
}

async function materialize(t, plan, index = 0) {
  const workspace = mkdtempSync(join(tmpdir(), "isolated trial "));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const result = await runEval({
    prompt: "Review input.", skills: [], executor: new MockExecutor(), model: "mock",
    environment: effectiveEnvironment(plan, index),
    baseDir: dirname(plan.evalFile), workspace,
  });
  t.after(() => result.cleanup());
  return { workspace, trajectory: result.trajectory };
}

test("Vally stages file-only dependencies only in isolated consumers and preserves setup", async t => {
  const f = fixture(t);
  const resolved = await plans(f);
  assert.match(readFileSync(f.out, "utf8"), /# Keep this comment/);
  for (const plan of resolved) {
    const consumer = plan.effectiveSpec.name === "target";
    const { workspace, trajectory } = await materialize(t, plan);
    const helper = join(workspace, "helper", "extensions", "dotnet.md");
    const expected = plan.variant === "plugin" || (plan.variant === "skilled" && consumer);
    assert.equal(existsSync(helper), expected, `${plan.variant}/${plan.effectiveSpec.name}`);
    if (expected) assert.equal(readFileSync(helper, "utf8"), "language guidance\n");
    const registered = trajectory.metadata.skillsLoaded.sort();
    assert.deepEqual(registered, plan.variant === "baseline" ? []
      : plan.variant === "skilled" ? [plan.effectiveSpec.name] : ["helper", "other", "target"]);
    assert.equal(readFileSync(join(workspace, "root.txt"), "utf8"), "root fixture");
    assert.equal(readFileSync(join(workspace, "child.txt"), "utf8"), "stimulus fixture");
    assert.equal(readFileSync(join(workspace, "order.txt"), "utf8"),
      consumer ? "target-root\nsecond\nstimulus\n" : "other-root\nstimulus\n");
    assert.equal(effectiveEnvironment(plan).commandTimeout, "5s");
  }
  const generated = parse(readFileSync(f.out, "utf8"));
  const base = parse(readFileSync(f.base, "utf8"));
  assert.deepEqual(generated.variants.baseline, base.variants.baseline);
  assert.deepEqual(Object.keys(generated.variants.plugin.environment), ["skills"]);
  assert.ok(generated.vary.includes("/environment/commands"));
});

test("explicit absent-helper fixture skips only the isolated bundle", async t => {
  const f = fixture(t);
  for (const plan of (await plans(f)).filter(plan => plan.effectiveSpec.name === "target")) {
    const { workspace, trajectory } = await materialize(t, plan, 1);
    assert.equal(existsSync(join(workspace, "helper")), plan.variant === "plugin");
    assert.equal(existsSync(join(workspace, absentMarker)), true);
    assert.equal(trajectory.output, "Review input.");
    assert.equal(readFileSync(join(workspace, "order.txt"), "utf8"), "target-root\nsecond\n");
  }
});

test("root and stimulus setup failures remain failures, with no later commands executed", async t => {
  for (const location of ["root", "stimulus"]) {
    const f = fixture(t);
    const evalFile = join(f.root, "tests", "demo", "target", "eval.yaml");
    const spec = parse(readFileSync(evalFile, "utf8"));
    const env = location === "root" ? spec.environment : spec.stimuli[0].environment;
    env.commands.unshift(nodeCommand("process.exit(17)"));
    write(evalFile, stringify(spec));
    const plan = (await plans(f)).find(plan => plan.variant === "skilled" && plan.effectiveSpec.name === "target");
    const work = mkdtempSync(join(tmpdir(), "isolated failure "));
    t.after(() => rmSync(work, { recursive: true, force: true }));
    await assert.rejects(applyEnvironment(effectiveEnvironment(plan), work, dirname(evalFile)),
      error => error.code === 17 && /Command failed/.test(error.message));
    assert.equal(existsSync(join(work, "order.txt")), location === "stimulus");
  }
});

test("root setup timeout remains enforced after command dispatch", async t => {
  const f = fixture(t);
  const path = join(f.root, "tests", "demo", "target", "eval.yaml");
  const spec = parse(readFileSync(path, "utf8"));
  spec.environment.commandTimeout = "1s";
  spec.environment.commands = [
    (process.platform === "win32" ? "" : "exec ") + nodeCommand(
      "require('node:fs').writeFileSync('timeout-started.txt','started');" +
      "setTimeout(() => require('node:fs').writeFileSync('timeout-survived.txt','survived'), 1500)"),
  ];
  write(path, stringify(spec));
  for (const plan of (await plans(f)).filter(plan =>
    plan.variant !== "plugin" && plan.effectiveSpec.name === "target")) {
    const work = join(f.root, `timeout-${plan.variant}`);
    mkdirSync(work);
    await assert.rejects(applyEnvironment(effectiveEnvironment(plan), work, dirname(path)), /Command failed/);
    assert.equal(existsSync(join(work, "timeout-started.txt")), true);
    assert.equal(existsSync(join(work, "order.txt")), false);
    if (process.platform !== "win32") {
      await delay(1500);
      assert.equal(existsSync(join(work, "timeout-survived.txt")), false);
    }
  }
});

test("noncanonical selected eval paths fail instead of skipping dependency setup", t => {
  const f = fixture(t);
  const result = generate(f, ["--eval-path", "./tests/demo/target/eval.yaml"]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /canonical repo-relative path/);
  assert.equal(existsSync(f.out), false);
});

test("Fusion routing and isolated bundle setup coexist in the generated experiment", t => {
  const f = fixture(t);
  const result = generate(f, ["--model", "auto", "--auto-tier", "hydrafusion",
    "--eval-path", "tests/demo/target/eval.yaml"]);
  assert.equal(result.status, 0, result.stderr);
  const doc = parse(readFileSync(f.out, "utf8"));
  assert.equal(doc.overrides.executor.config.autoTier, "hydrafusion");
  assert.ok(doc.variants.skilled.environment.commands.length > 0);
});

test("large root commands from sibling evals fit in a single generated experiment", async t => {
  const f = fixture(t);
  for (const skill of ["target", "other"]) {
    const path = join(f.root, "tests", "demo", skill, "eval.yaml");
    const spec = parse(readFileSync(path, "utf8"));
    spec.environment.commands = [nodeCommand(
      `require('node:fs').writeFileSync('selected.txt','${skill}');/*${"x".repeat(2300)}*/`)];
    write(path, stringify(spec));
  }
  for (const plan of (await plans(f)).filter(plan => plan.variant === "skilled")) {
    const work = join(f.root, `large-${plan.effectiveSpec.name}`);
    mkdirSync(work);
    await applyEnvironment(effectiveEnvironment(plan), work,
      join(f.root, "tests", "demo", plan.effectiveSpec.name));
    assert.equal(readFileSync(join(work, "selected.txt"), "utf8"), plan.effectiveSpec.name);
  }
});

test("malformed declarations and duplicate root/stimulus commands fail before output", async t => {
  for (const declaration of [
    "[]", "{}", '{"target":["../outside"]}', '{"target":["missing"]}',
    '{"target":["target"]}', '{"target":["helper","helper"]}', '{"unknown":["helper"]}',
  ]) {
    const f = fixture(t);
    write(join(f.root, "tests", "demo", "isolated-dependencies.json"), declaration);
    const result = generate(f);
    assert.equal(result.status, 1, declaration);
    assert.equal(existsSync(f.out), false, declaration);
  }
  const f = fixture(t);
  const evalFile = join(f.root, "tests", "demo", "target", "eval.yaml");
  const spec = parse(readFileSync(evalFile, "utf8"));
  spec.stimuli[0].environment.commands.push(spec.environment.commands[0]);
  write(evalFile, stringify(spec));
  const result = generate(f);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Duplicate commands/);
  assert.equal(existsSync(f.out), false);
  spec.stimuli[0].environment.commands.pop();
  spec.environment.commands.push(spec.environment.commands[0]);
  write(evalFile, stringify(spec));
  const duplicateRoot = generate(f);
  assert.equal(duplicateRoot.status, 1);
  assert.match(duplicateRoot.stderr, /Duplicate root setup commands/);
});

test("unsupported base shapes and parameterized setup fail rather than erase coverage", t => {
  for (const change of ["commands", "skills", "glob", "params"]) {
    const f = fixture(t);
    const doc = parse(readFileSync(f.base, "utf8"));
    if (change === "commands") doc.variants.skilled.environment.commands = ["echo must-survive"];
    if (change === "skills") doc.variants.skilled.environment.skills = [];
    if (change === "glob") doc.evals = ["tests/**/eval.yaml"];
    if (change === "params") {
      const path = join(f.root, "tests", "demo", "target", "eval.yaml");
      write(path, readFileSync(path, "utf8").replace("Review this input.", "Review ${INPUT=some input}."));
    }
    write(f.base, stringify(doc));
    const result = generate(f);
    assert.notEqual(result.status, 0, change);
    assert.equal(existsSync(f.out), false, change);
  }
});

test("static template stays runnable for every plugin; only generation adds the hook", async () => {
  // CI reads the base experiment from the evaluated checkout but runs the
  // generator from trusted main, and falls back to the static file on generator
  // failure. A guard in the static file would fail every plugin's skilled arm.
  const canonical = parse(readFileSync(join(repo, "dotnet-skills.experiment.yaml"), "utf8"));
  assert.equal(canonical.variants.skilled.environment.commands, undefined);
  assert.ok(!canonical.vary.includes("/environment/commands"));
});

test("plugins without declarations retain inherited commands and need no dependency hook", async t => {
  const f = fixture(t);
  rmSync(join(f.root, "tests", "demo", "isolated-dependencies.json"));
  const resolved = await plans(f);
  for (const plan of resolved.filter(plan => plan.variant === "skilled")) {
    const { workspace } = await materialize(t, plan);
    assert.equal(existsSync(join(workspace, "helper")), false);
    assert.equal(readFileSync(join(workspace, "order.txt"), "utf8"),
      plan.effectiveSpec.name === "target" ? "target-root\nsecond\nstimulus\n" : "other-root\nstimulus\n");
  }
});

test("trusted CI tool layout and metacharacters in helper paths work without content-side modules", async t => {
  const f = fixture(t);
  const trusted = join(f.root, "trusted & %PATH% ! ' src", "eng", "vally-adapter");
  mkdirSync(trusted, { recursive: true });
  for (const name of ["gen-experiment.mjs", "isolated-dependencies.mjs"]) {
    copyFileSync(join(repo, "eng", "vally-adapter", name), join(trusted, name));
  }
  const runnerTemp = join(f.root, "runner temp");
  const tools = join(runnerTemp, "evaluation-tools");
  mkdirSync(tools, { recursive: true });
  write(join(tools, "package.json"), '{"private":true}');
  symlinkSync(join(repo, "eng", "evaluation-tools", "node_modules"), join(tools, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  const result = spawnSync(process.execPath, [
    join(trusted, "gen-experiment.mjs"), "--plugin", "demo", "--base", f.base,
    "--content-root", f.root, "--out", f.out,
  ], { encoding: "utf8", env: { ...process.env, RUNNER_TEMP: runnerTemp } });
  assert.equal(result.status, 0, result.stderr);
  const plan = (await resolveExperiment(f.out)).plans.find(plan =>
    plan.variant === "skilled" && plan.effectiveSpec.name === "target");
  const { workspace } = await materialize(t, plan);
  assert.equal(readFileSync(join(workspace, "helper", "extensions", "dotnet.md"), "utf8"), "language guidance\n");
});

test("dependency copy rejects collisions, missing sources, links and junctions", t => {
  const f = fixture(t);
  const work = join(f.root, "work");
  mkdirSync(work);
  write(join(work, "helper"), "keep");
  assert.throws(() => stageDependencies(f.skills, ["helper"], work), /conflicts/);
  assert.equal(readFileSync(join(work, "helper"), "utf8"), "keep");
  assert.throws(() => stageDependencies(f.skills, ["missing"], work), /ENOENT/);
  const outside = join(f.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(f.skills, "helper", "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => stageDependencies(f.skills, ["helper"], work), /plain files/);
});

test("generated setup fails if a dependency disappears after generation", async t => {
  const f = fixture(t);
  const plan = (await plans(f)).find(plan => plan.variant === "skilled" && plan.effectiveSpec.name === "target");
  rmSync(join(f.skills, "helper", "SKILL.md"));
  const work = join(f.root, "work");
  mkdirSync(work);
  await assert.rejects(applyEnvironment(effectiveEnvironment(plan), work, dirname(plan.evalFile)), /ENOENT/);
  assert.equal(existsSync(join(work, "order.txt")), false);
});

test("a filtered consumer stages its bundle without loading a parameterized sibling", async t => {
  const f = fixture(t);
  const sibling = join(f.root, "tests", "demo", "other", "eval.yaml");
  write(sibling, readFileSync(sibling, "utf8").replace("Review this input.", "Review ${INPUT=some input}."));
  const selected = ["--eval-path", "tests/demo/target/eval.yaml"];
  const result = generate(f, selected);
  assert.equal(result.status, 0, result.stderr);
  const { plans: resolved } = await resolveExperiment(f.out);
  assert.equal(resolved.length, 3);
  assert.ok(resolved.every(plan => plan.effectiveSpec.name === "target"));
  const { workspace } = await materialize(t, resolved.find(plan => plan.variant === "skilled"));
  assert.equal(readFileSync(join(workspace, "helper", "extensions", "dotnet.md"), "utf8"), "language guidance\n");
  const unfiltered = generate(f);
  assert.equal(unfiltered.status, 1);
  assert.match(unfiltered.stderr, /non-parameterized evals/);
});

test("only generation failures for legs without selected bundle consumers allow static fallback", t => {
  const f = fixture(t);
  const consumer = ["--eval-path", "tests/demo/target/eval.yaml"];
  const unrelated = ["--eval-path", "tests/demo/other/eval.yaml"];
  const badOverride = ["--model", "not a model"];
  assert.equal(generate(f, [...consumer, ...badOverride]).status, 1);
  assert.equal(generate(f, [...unrelated, ...badOverride]).status, 2);
  assert.equal(existsSync(f.out), false);
  const result = generate(f, unrelated);
  assert.equal(result.status, 0, result.stderr);
  const generated = parse(readFileSync(f.out, "utf8"));
  assert.equal(generated.variants.skilled.environment.commands, undefined);
});
