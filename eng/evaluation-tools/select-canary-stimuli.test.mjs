import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import { selectCanaryStimuli } from "./select-canary-stimuli.mjs";

const fixture = `defaults: { runs: 1 }
stimuli:
  - name: Run with fixtures
    prompt: |
      Use existing fixtures.
    environment:
      files:
        - src: fixtures/test
          dest: .
  - name: Unrelated
    prompt: Do not select.
  - name: "Dormancy: routine task"
    tags:
      expect_activation: "false"
    prompt: Keep the skill dormant.
`;

test("selects only named stimuli and retains prompts, fixtures and activation metadata", () => {
  const output = selectCanaryStimuli(fixture, ["Dormancy: routine task", "Run with fixtures"]);
  const { defaults, stimuli } = parse(fixture);
  assert.deepEqual(parse(output), { defaults, stimuli: [stimuli[2], stimuli[0]] });
});

test("fails closed on oversized lists or a missing or ambiguous stimulus", () => {
  const ambiguous = fixture.replace("name: Unrelated", "name: Run with fixtures");
  for (const [names, source, error] of [
    [Array.from({ length: 16 }, (_, index) => `Stimulus ${index}`), fixture, /1–15 unique/],
    [["Removed"], fixture, /matched 0 entries/],
    [["Run with fixtures"], ambiguous, /matched 2 entries/],
  ]) {
    assert.throws(() => selectCanaryStimuli(source, names), error);
  }
});
