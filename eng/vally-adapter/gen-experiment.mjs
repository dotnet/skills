#!/usr/bin/env node

/**
 * gen-experiment — append a `plugin` variant to the canonical dotnet-skills
 * experiment for one plugin.
 *
 * Why this exists: Vally's `environment.skills` has no glob/enumeration, and
 * every entry must be a directory containing its own SKILL.md. So "load the
 * whole plugin" (the dashboard's Plugin role) can't be written statically the
 * way `baseline`/`skilled` are. Because each CI eval leg is scoped to a single
 * plugin, we can enumerate that plugin's skill directories once and emit a
 * per-leg experiment file that adds a third `plugin` variant.
 *
 * The base file's settings are preserved. Plugins with an isolated-dependencies
 * declaration also get a file-only setup hook in the skilled variant.
 * A `plugin:` variant block is appended under `variants:`
 * (which is the last top-level key in the base file, so an end-of-file append
 * is correct and leaves the rest untouched).
 *
 * Usage:
 *   node gen-experiment.mjs --plugin <name> \
 *     [--base dotnet-skills.experiment.yaml] [--content-root .] [--out <file>]
 *
 * Emits the generated file path on stdout (last line) for shell capture.
 */

import { readFileSync, writeFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { injectIsolatedSetup, readIsolatedDependencies } from "./isolated-dependencies.mjs";

const { values: opts } = parseArgs({
  options: {
    plugin: { type: "string" },
    base: { type: "string", default: "dotnet-skills.experiment.yaml" },
    "content-root": { type: "string", default: "." },
    out: { type: "string" },
    "eval-path": { type: "string", multiple: true },
    "variant-name": { type: "string", default: "plugin" },
    model: { type: "string" },
    "judge-model": { type: "string" },
    "auto-tier": { type: "string" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});

if (opts.help || !opts.plugin) {
  console.log(`Usage:
  node gen-experiment.mjs --plugin <name> [--base <file>] [--content-root <dir>] [--out <file>]

Appends a '<variant-name>' (default: plugin) variant to the base experiment that
loads every skill directory in plugins/<plugin>/skills that has a SKILL.md.

Options:
  --plugin <name>         Plugin to build the plugin variant for (required).
  --base <file>           Base experiment YAML (default: dotnet-skills.experiment.yaml).
  --content-root <dir>    Root containing plugins/ (default: .).
  --out <file>            Output path (default: <base without .yaml>.<plugin>.plugin.yaml).
  --eval-path <path>      Exact repo-relative eval.yaml selected for this run (repeatable).
  --variant-name <name>   Name for the injected variant (default: plugin).
  --model <id>            Override overrides.model in the copied base (executor model).
  --judge-model <id>      Override overrides.judge_model in the copied base (compare judge).
  --auto-tier <id>        Set the Auto executor routing tier (requires --model auto).
  --help                  Show this help`);
  process.exit(opts.help ? 0 : 1);
}

// Reject anything that isn't a single directory name so it can't traverse out
// of plugins/. The caller (CI) already validates, but keep the tool safe standalone.
if (!/^[A-Za-z0-9._-]+$/.test(opts.plugin) || opts.plugin === "." || opts.plugin.includes("..")) {
  console.error(`Error: invalid --plugin "${opts.plugin}" (must be a single directory name, not '.', no '..')`);
  process.exit(1);
}

const contentRoot = resolve(opts["content-root"]);
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts["variant-name"]) || opts["variant-name"].includes("..")) {
  throw new Error("Invalid --variant-name (expected a simple name)");
}
const skillsDir = join(contentRoot, "plugins", opts.plugin, "skills");

if (!existsSync(skillsDir) || !statSync(skillsDir).isDirectory()) {
  console.error(`Error: no skills directory at ${skillsDir}`);
  process.exit(1);
}

// Enumerate every direct child directory that carries a SKILL.md. This is the
// whole plugin as Vally can load it; agent.* skills are included when present
// because "the plugin" means every skill, not just the ones under test.
const skillDirs = readdirSync(skillsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .filter((name) => existsSync(join(skillsDir, name, "SKILL.md")))
  .sort();

if (skillDirs.length === 0) {
  console.error(`Error: plugins/${opts.plugin}/skills contains no skill directory with a SKILL.md`);
  process.exit(1);
}

const skillLines = skillDirs
  .map((name) => `        - plugins/${opts.plugin}/skills/${name}`)
  .join("\n");

const variantBlock = [
  `  ${opts["variant-name"]}:`,
  `    environment:`,
  `      skills:`,
  skillLines,
  ``,
].join("\n");

// Optionally override the executor/judge model in the copied `overrides:` block
// so a cross-family CI matrix can fan a single base experiment across models
// (IMPACT-ANALYSIS.md §10). The base file is machine-authored with `model:` /
// `judge_model:` appearing only inside `overrides:`, so a targeted line rewrite
// is safe and preserves the text-append design. The CI caller already
// allowlist-validates these ids; re-check the shape here so the standalone tool
// can never be fed a newline or shell-injection payload.
const modelIdRe = /^[A-Za-z0-9._-]+$/;
function overrideOverride(text, key, flag, value) {
  if (value === undefined) return text;
  if (!modelIdRe.test(value)) {
    throw new Error(`Invalid ${flag} "${value}" (must match ${modelIdRe})`);
  }
  // Anchor to a whole line whose only leading content is whitespace then the
  // exact key — `^(\s*)model:` cannot match `  judge_model:` (non-space before
  // `model:`), so the two keys never collide.
  const re = new RegExp(`^(\\s*)${key}:[^\\n]*$`, "m");
  if (!re.test(text)) {
    throw new Error(`Base experiment ${opts.base} has no '${key}:' line to override`);
  }
  return text.replace(re, `$1${key}: ${value}`);
}
const dependencies = readIsolatedDependencies(contentRoot, opts.plugin, skillDirs);
const evalPaths = opts["eval-path"];
if (evalPaths?.some(path => !skillDirs.some(skill =>
  path === `tests/${opts.plugin}/${skill}/eval.yaml` && !skill.startsWith("agent.")))) {
  throw new Error("--eval-path must be a canonical repo-relative path to a plugin skill eval.");
}
if (opts["auto-tier"] !== undefined
    && (opts.model !== "auto" || opts["auto-tier"] !== "hydrafusion")) {
  throw new Error("--auto-tier supports only hydrafusion with --model auto");
}
const requiresBundle = Object.keys(dependencies).some(skill =>
  !evalPaths || evalPaths.includes(`tests/${opts.plugin}/${skill}/eval.yaml`));
try {
  const baseText = readFileSync(resolve(opts.base), "utf-8");
  if (!/^variants:/m.test(baseText)) {
    throw new Error(`Base experiment ${opts.base} has no top-level 'variants:' key`);
  }
  if (new RegExp(`^\\s{2}${opts["variant-name"]}:\\s*$`, "m").test(baseText)) {
    throw new Error(`Base experiment already defines a '${opts["variant-name"]}' variant`);
  }
  let base = baseText.endsWith("\n") ? baseText : baseText + "\n";
  base = overrideOverride(base, "model", "--model", opts.model);
  base = overrideOverride(base, "judge_model", "--judge-model", opts["judge-model"]);
  if (opts["auto-tier"] !== undefined) {
    if (/^\s+executor:/m.test(base)) {
      throw new Error("Base experiment already defines executor configuration");
    }
    const withTier = base.replace(/^overrides:\s*$/m,
      "overrides:\n  executor:\n    name: copilot-sdk\n    config:\n      autoTier: hydrafusion");
    if (withTier === base) {
      throw new Error(`Base experiment ${opts.base} has no bare 'overrides:' line for the Fusion executor tier`);
    }
    base = withTier;
  }
  const out = resolve(
    opts.out ?? `${resolve(opts.base).replace(/\.ya?ml$/i, "")}.${opts.plugin}.plugin.yaml`,
  );
  const injected = await injectIsolatedSetup(base, contentRoot, opts.plugin, skillDirs, dependencies, evalPaths, out);
  writeFileSync(out, injected + variantBlock);
  console.error(
    `Appended '${opts["variant-name"]}' variant with ${skillDirs.length} skill(s) for plugin '${opts.plugin}'`,
  );
  console.log(out);
} catch (error) {
  console.error(error);
  // CI may use the static experiment only when we proved no selected eval
  // requires a bundle. Unclassified failures (including manifest errors) are fatal.
  process.exitCode = requiresBundle || opts.model === "auto" ? 1 : 2;
}
