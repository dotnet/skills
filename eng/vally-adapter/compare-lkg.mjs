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

function changed(older, newer, path) {
  return git("diff", "--no-ext-diff", "--name-only", older, newer, "--", path) !== "";
}

function eligible(preference) {
  return preference?.conclusive === true && preference.underpowered === false && isScore(preference.netWin);
}

export function compareLkg(verdicts, { base, head, dashboardRef }) {
  if (!sha.test(base) || !sha.test(head)) throw new Error("LKG requires the bound PR base and head SHAs");
  const mergeBase = git("merge-base", base, head);
  const files = new Set(git("ls-tree", "-r", "--name-only", dashboardRef, "--", "data").split("\n"));
  const histories = new Map();
  const ancestry = new Map();
  const testTreeChanges = new Map();
  function evalTreeChanged(from) {
    // Vally specs can stage files from other suites, even across plugins.
    if (!testTreeChanges.has(from)) testTreeChanges.set(from, changed(from, head, "tests/"));
    return testTreeChanges.get(from);
  }
  const rows = [];

  for (const verdict of verdicts) {
    if (verdict.skillKind !== "skill") continue;
    const { plugin, skillName, model, judgeModel } = verdict;
    if (typeof plugin !== "string" || !slug.test(plugin) || typeof skillName !== "string" || !slug.test(skillName)) {
      throw new Error("Invalid skill artifact path for LKG comparison");
    }

    const row = { plugin, skillName, model, judgeModel, current: verdict.netWin };
    rows.push(row);
    const path = `tests/${plugin}/${skillName}/`;
    if (verdict.isCanary) {
      row.reason = "Infrastructure canary uses a stimulus subset";
      continue;
    }
    if (changed(mergeBase, head, path)) {
      row.reason = "Eval inputs changed in this PR";
      if (!git("ls-tree", mergeBase, "--", `${path}eval.yaml`)) row.reason += " (new eval; no comparable baseline)";
      continue;
    }
    if (evalTreeChanged(mergeBase)) {
      row.reason = "Shared eval inputs may have changed in this PR";
      continue;
    }
    if (!eligible(verdict) || !["VALID_PASS", "VALID_NO_CHANGE"].includes(verdict.state)
        || verdict.errors?.length || verdict.recoveredErrors?.length
        || verdict.executionContext?.executorRecovered
        || verdict.scenarios?.some((scenario) => scenario.timedOut)) {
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
          || historical.timedOut !== false || historical.hadRecovery !== false
          || historical.targetActivationFailed || historical.completionRegressed
          || historical.activationContract?.passed === false || !eligible(historical.preference)) continue;
      if (!ancestry.has(commit)) ancestry.set(commit, ancestor(commit, base));
      if (!ancestry.get(commit)) continue;

      // Do not pick older results to get around a changed measurement.
      if (changed(commit, head, path)) {
        row.reason = "Eval inputs differ from the dashboard baseline";
        break;
      }
      if (evalTreeChanged(commit)) {
        row.reason = "Shared eval inputs may differ from the dashboard baseline";
        break;
      }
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
