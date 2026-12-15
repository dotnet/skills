import { execFileSync, spawnSync } from "node:child_process";

const tolerance = 0.15;
const sha = /^[a-f0-9]{40}$/i;
const slug = /^[a-z0-9][a-z0-9._-]*$/i;
const isScore = (value) => Number.isFinite(value) && Math.abs(value) <= 1;

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

function ancestor(older, newer) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", older, newer], { encoding: "utf8" });
  if (result.status === 0 || result.status === 1) return result.status === 0;
  throw new Error(`Could not check ancestry of ${older}: ${result.error ?? result.stderr}`);
}

function isAvailableCommit(commit) {
  const result = spawnSync("git", ["cat-file", "-e", `${commit}^{commit}`], { encoding: "utf8" });
  if (result.status === 0) return true;
  if (/not a valid object name|could not get object info|bad object/i.test(result.stderr ?? "")) return false;
  throw new Error(`Could not verify dashboard commit ${commit}: ${result.error ?? result.stderr}`);
}

function comparableInputs(older, newer, skillDirectories) {
  const paths = git("diff", "--no-ext-diff", "--name-only", older, newer).split("\n").filter(Boolean);
  if (paths.some((path) => path.startsWith("tests/"))) {
    return "Shared eval inputs may have changed";
  }
  if (paths.some((path) => !skillDirectories.some((directory) => path.startsWith(directory)))) {
    return "Measurement inputs changed outside the evaluated skill directories";
  }
  return null;
}

function eligible(preference) {
  return preference?.conclusive === true && preference.underpowered === false && isScore(preference.netWin);
}

export function compareLkg(verdicts, { base, head, toolingSha, dashboardRef }) {
  if (!sha.test(base) || !sha.test(head) || !sha.test(toolingSha)) {
    throw new Error("LKG requires the bound PR base, head, and trusted tooling SHAs");
  }
  const mergeBase = git("merge-base", base, head);
  const files = new Set(git("ls-tree", "-r", "--name-only", dashboardRef, "--", "data").split("\n"));
  const histories = new Map();
  const ancestry = new Map();
  const rows = [];

  const skillDirectories = verdicts
    .filter((verdict) => verdict.skillKind === "skill"
      && typeof verdict.plugin === "string" && slug.test(verdict.plugin)
      && typeof verdict.skillName === "string" && slug.test(verdict.skillName))
    .map((verdict) => `plugins/${verdict.plugin}/skills/${verdict.skillName}/`);
  const prInputChange = comparableInputs(mergeBase, head, skillDirectories);

  for (const verdict of verdicts) {
    if (verdict.skillKind !== "skill") continue;
    const { plugin, skillName, model, judgeModel } = verdict;
    if (typeof plugin !== "string" || !slug.test(plugin) || typeof skillName !== "string" || !slug.test(skillName)) {
      throw new Error("Invalid skill artifact path for LKG comparison");
    }

    const row = { plugin, skillName, model, judgeModel, current: verdict.netWin };
    rows.push(row);
    if (verdict.isCanary) {
      row.reason = "Infrastructure canary uses a stimulus subset";
      continue;
    }
    if (prInputChange) {
      row.reason = prInputChange;
      continue;
    }
    if (!eligible(verdict) || !["VALID_PASS", "VALID_NO_CHANGE"].includes(verdict.state)
        || verdict.errors?.length || verdict.recoveredErrors?.length
        || verdict.executionContext?.executorRecovered
        || verdict.scenarios?.some((scenario) => scenario.timedOut || scenario.baselineTimedOut)) {
      row.reason = "PR result is not clean, conclusive evidence";
      continue;
    }

    if (!histories.has(plugin)) {
      const file = `data/${plugin}.json`;
      const history = files.has(file) ? JSON.parse(git("show", `${dashboardRef}:${file}`)).entries.SkillValue ?? [] : [];
      histories.set(plugin, [...history].sort((a, b) => b.date - a.date));
    }
    let hasSkill = false;
    for (const entry of histories.get(plugin)) {
      const historical = entry.skills.find((skill) => skill.skill === skillName);
      if (!historical) continue;
      hasSkill = true;
      const commit = entry.commit?.id;
      if (entry.model !== model || entry.judgeModel !== judgeModel || !sha.test(commit)
          || historical.timedOut !== false || historical.baselineTimedOut !== false
          || historical.hadRecovery !== false
          || historical.targetActivationFailed || historical.completionRegressed
          || historical.activationContract?.passed === false || !eligible(historical.preference)) continue;
      if (!isAvailableCommit(commit)) continue;
      if (!ancestry.has(commit)) ancestry.set(commit, ancestor(commit, base));
      if (!ancestry.get(commit)) continue;

      // Skill-directory changes are the feature under evaluation. Any other
      // tracked repository change can alter the evaluator or measurement.
      // The reusable workflow runs trusted tooling at workflow_sha, which can
      // differ from the PR head even when the head contains only a skill edit.
      const historicalInputChange = comparableInputs(commit, head, skillDirectories)
        ?? comparableInputs(commit, toolingSha, skillDirectories);
      if (historicalInputChange) {
        row.reason = `${historicalInputChange} since the dashboard baseline`;
        continue;
      }
      delete row.reason;
      row.baseline = historical.preference.netWin;
      row.commit = commit;
      row.delta = row.current - row.baseline;
      row.regressed = row.delta < -tolerance - Number.EPSILON;
      break;
    }
    if (!row.commit && !row.reason) {
      row.reason = hasSkill
        ? "No clean dashboard baseline for this executor/judge pair"
        : "No dashboard baseline (new skill or no retained history)";
    }
  }
  return rows;
}

const text = (value) => String(value).replace(/[&<>|`\\\r\n]/g, (char) =>
  `&#${char.charCodeAt(0)};`);
const rate = (value) => isScore(value) ? `${(value * 100).toFixed(1)}%` : "-";

export function formatLkg(rows) {
  if (!rows.length) return "";
  const lines = [
    "### Delta vs main (last known good)",
    "",
    "A drop greater than 15 percentage points (pp) in net win blocks `evaluation-status`. Skipped comparisons do not change the existing verdict.",
    "",
    "| Skill | Executor / judge | PR | Main (commit) | Delta | Gate |",
    "| --- | --- | ---: | --- | ---: | --- |",
  ];
  for (const row of rows) {
    lines.push(`| ${text(row.plugin)}/${text(row.skillName)} | ${text(row.model)} / ${text(row.judgeModel)} | ${rate(row.current)} | ${
      row.commit ? `${rate(row.baseline)} (\`${row.commit.slice(0, 7)}\`)` : "-"
    } | ${row.commit ? `${row.delta > 0 ? "+" : ""}${(row.delta * 100).toFixed(1)} pp` : "-"} | ${
      row.regressed ? "**Regression**" : row.reason ?? "Within tolerance"
    } |`);
  }
  return lines.join("\n") + "\n";
}
