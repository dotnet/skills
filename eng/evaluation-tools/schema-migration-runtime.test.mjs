import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gradeTrajectory, loadEvalSpec } from "@microsoft/vally";

const stimulus = { name: "schema migration runtime", prompt: "Exercise the grader." };

function trajectory(events = []) {
  return { stimulus, events };
}

function completedToolCall(toolName) {
  return [
    {
      type: "tool_call",
      data: { toolCallId: `call-${toolName}`, toolName, arguments: {} },
    },
    {
      type: "tool_result",
      data: { toolCallId: `call-${toolName}`, toolName, result: "ok" },
    },
  ];
}

async function grade(config, events) {
  return gradeTrajectory(trajectory(events), [config], { stimulus });
}

test("top-level defaults survive the Vally runtime loader", async () => {
  const root = await mkdtemp(join(tmpdir(), "vally-schema-defaults-"));
  const valid = join(root, "valid.yaml");
  const invalid = join(root, "invalid.yaml");
  await writeFile(valid, `
name: defaults-runtime
defaults:
  runs: 3
  timeout: 7m
  model: gpt-5.6-luna
stimuli:
  - name: Scenario
    prompt: Do the work.
`);
  await writeFile(invalid, `
name: invalid-defaults
defaults:
  runs: 0
stimuli:
  - name: Scenario
    prompt: Do the work.
`);

  try {
    const spec = await loadEvalSpec(valid);
    assert.deepEqual(spec.defaults, {
      runs: 3,
      timeout: "7m",
      model: "gpt-5.6-luna",
    });
    await assert.rejects(
      loadEvalSpec(invalid),
    /defaults\.runs must be a positive integer/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("tool-calls required and disallowed lists affect trajectory results", async () => {
  const requiredSpec = await loadEvalSpec(
    join("tests", "dotnet-advanced", "csharp-scripts", "eval.yaml"),
  );
  const required = requiredSpec.stimuli[0].graders.find(
    (grader) => grader.type === "tool-calls",
  );
  assert.equal((await grade(required, completedToolCall("bash"))).passed, true);
  assert.equal((await grade(required, completedToolCall("view"))).passed, false);

  const disallowedSpec = await loadEvalSpec(
    join("tests", "dotnet-test", "test-value-evidence", "eval.yaml"),
  );
  const disallowed = disallowedSpec.stimuli[0].graders.find(
    (grader) => grader.type === "tool-calls",
  );
  assert.equal((await grade(disallowed, completedToolCall("view"))).passed, true);
  assert.equal((await grade(disallowed, completedToolCall("bash"))).passed, false);
});

test("read-only test-quality evals reject shell and file-mutation tools", async () => {
  for (const path of [
    join("tests", "dotnet-test", "assertion-quality", "eval.yaml"),
    join("tests", "dotnet-test", "grade-tests", "eval.yaml"),
  ]) {
    const spec = await loadEvalSpec(path);
    const graders = spec.stimuli.flatMap((item) => item.graders ?? [])
      .filter((grader) => grader.type === "tool-calls"
        && grader.config?.disallowed?.includes("bash"));
    assert.ok(graders.length > 0, `${path} must retain read-only tool guards`);

    for (const grader of graders) {
      for (const tool of [
        "bash", "powershell", "execute", "shell", "run_shell_command",
        "local_shell", "edit", "create", "delete", "remove", "apply_patch",
      ]) {
        assert.ok(
          grader.config.disallowed.includes(tool),
          `${path} must disallow ${tool}`,
        );
        assert.equal(
          (await grade(grader, completedToolCall(tool))).passed,
          false,
          `${path} must reject ${tool}`,
        );
      }
    }
  }
});

test("predictable-output reviews reject additional file-mutation aliases", async () => {
  const spec = await loadEvalSpec(
    join("tests", "dotnet-test", "assertion-quality", "eval.yaml"),
  );
  const names = [
    "Review generated registry verification",
    "Review embedded result payload verification",
    "Review provider information verification",
    "Review summary and option diagnostic verification",
    "Review forwarded stream record verification",
    "Review filtered acceptance run verification",
    "Preserve intentionally partial and variable output contracts",
  ];
  for (const name of names) {
    const item = spec.stimuli.find((entry) => entry.name === name);
    assert.ok(item, `missing scenario: ${name}`);
    const grader = item.graders.find((entry) => entry.type === "tool-calls");
    assert.ok(grader, `${name} must have a tool-calls grader`);
    assert.equal((await grade(grader, completedToolCall("view"))).passed, true);
    for (const tool of ["rename", "move", "write", "write_file", "append", "append_file"]) {
      assert.equal((await grade(grader, completedToolCall(tool))).passed, false, `${name} must reject ${tool}`);
    }
  }
});

test("skill-invocation required list affects trajectory results", async () => {
  const required = {
    type: "skill-invocation",
    config: { required: ["target-skill"] },
  };
  assert.equal(
    (
      await grade(required, [
        { type: "skill_activation", data: { name: "target-skill" } },
      ])
    ).passed,
    true,
  );
  assert.equal(
    (
      await grade(required, [
        { type: "skill_activation", data: { name: "other-skill" } },
      ])
    ).passed,
    false,
  );
});

const noSkillSpecs = [
  ["dotnet-upgrade", "migrate-dotnet8-to-dotnet9"],
];

const declineSpecs = [
  ["dotnet-nuget", "convert-to-cpm", "Decline CPM conversion for packages.config project"],
  ["dotnet-diag", "android-tombstone-symbolication", "Reject iOS crash log as wrong format"],
  ["dotnet-diag", "clr-activation-debugging", "Decline non-CLR-activation issue"],
  ["dotnet-diag", "dump-collect", "Decline dump analysis request"],
];

for (const [plugin, skill, name] of declineSpecs) {
  test(`${plugin}/${skill} decline checks outcomes without an activation contract`, async () => {
    const spec = await loadEvalSpec(join("tests", plugin, skill, "eval.yaml"));
    const item = spec.stimuli.find((entry) => entry.name === name);
    assert.ok(item, `missing scenario: ${name}`);
    assert.ok(item.graders?.length > 0, `${name} must retain outcome graders`);
    assert.equal(
      item.graders.some((grader) => grader.type === "skill-invocation"),
      false,
      `${name} must not penalize skill activation`,
    );
    assert.notEqual(
      String(item.tags?.expect_activation).trim().toLowerCase(),
      "false",
      `${name} must remain preference evidence, not a dormancy contract`,
    );
  });
}

test("migrated no-skill graders enumerate and reject every plugin skill", async () => {
  for (const [plugin, skill] of noSkillSpecs) {
    const pluginSkills = (
      await readdir(join("plugins", plugin, "skills"), { withFileTypes: true })
    )
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    const spec = await loadEvalSpec(join("tests", plugin, skill, "eval.yaml"));
    const graders = spec.stimuli
      .flatMap((item) => item.graders ?? [])
      .filter((item) => item.type === "skill-invocation");

    assert.ok(graders.length > 0, `${plugin}/${skill} has no skill-invocation grader`);
    for (const grader of graders) {
      assert.deepEqual(
        [...grader.config.disallowed].sort(),
        pluginSkills,
        `${plugin}/${skill} must reject every skill available in the plugin`,
      );
      assert.equal((await grade(grader, [])).passed, true);
      for (const activatedSkill of pluginSkills) {
        const result = await grade(grader, [
          { type: "skill_activation", data: { name: activatedSkill } },
        ]);
        assert.equal(
          result.passed,
          false,
          `${plugin}/${skill} allowed ${activatedSkill}`,
        );
      }
    }
  }
});
