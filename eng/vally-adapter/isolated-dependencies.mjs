import { cpSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const absentMarker = ".vally-no-isolated-dependencies";

function assertName(name) {
  if (!namePattern.test(name) || name.includes("..")) {
    throw new Error(`Invalid isolated dependency name: ${JSON.stringify(name)}`);
  }
}

function assertInside(root, path) {
  const rel = relative(realpathSync(root), realpathSync(path));
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new Error(`Isolated dependency escapes ${root}: ${path}`);
  }
}

function optionalStat(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

// Reject links throughout the tree, including Windows junctions. Dependency
// declarations are content, not authority to copy arbitrary host files.
function assertPlainTree(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
    throw new Error(`Isolated dependency must contain only plain files/directories: ${path}`);
  }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) assertPlainTree(join(path, entry));
  }
}

function dependencySources(skillsDir, dependencies) {
  return dependencies.map(name => {
    assertName(name);
    const source = join(skillsDir, name);
    assertInside(skillsDir, source);
    assertPlainTree(source);
    if (!lstatSync(join(source, "SKILL.md")).isFile()) {
      throw new Error(`Isolated dependency has no SKILL.md: ${source}`);
    }
    return source;
  });
}

export function stageDependencies(skillsDir, dependencies, workDir = process.cwd()) {
  const sources = dependencySources(skillsDir, dependencies);
  const marker = join(workDir, absentMarker);
  const markerStat = optionalStat(marker);
  if (markerStat) {
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
      throw new Error(`Absent-helper marker must be a plain file: ${marker}`);
    }
    // This opt-out only affects the isolated setup hook. The plugin arm still
    // gets its real production surface, and the baseline never runs this hook.
    return;
  }
  for (const source of sources) {
    const dest = join(workDir, relative(skillsDir, source));
    if (optionalStat(dest)) {
      throw new Error(`Isolated dependency conflicts with existing workspace path: ${dest}`);
    }
  }
  for (const source of sources) {
    cpSync(source, join(workDir, relative(skillsDir, source)), {
      recursive: true, errorOnExist: true, force: false,
    });
  }
}

function trustedRequire() {
  const local = new URL("../evaluation-tools/package.json", import.meta.url);
  const candidates = [fileURLToPath(local)];
  if (process.env.RUNNER_TEMP) {
    candidates.push(join(process.env.RUNNER_TEMP, "evaluation-tools", "package.json"));
  }
  for (const candidate of candidates) {
    const require = createRequire(candidate);
    try {
      require.resolve("@microsoft/vally");
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
      continue;
    }
    return require;
  }
  throw new Error("Isolated dependencies require the pinned eng/evaluation-tools installation (npm ci).");
}

// Only names are interpolated into shell text. All code, paths, and root setup
// commands travel inside base64, so shell metacharacters in checkout paths or
// authored commands cannot become part of the surrounding command.
function setupCommand(code) {
  const payload = Buffer.from(code).toString("base64");
  if (/["%!\r\n]/.test(process.execPath) && process.platform === "win32") {
    throw new Error("Cannot safely quote the Node executable path for cmd.exe.");
  }
  const node = process.platform === "win32"
    ? `"${process.execPath}"`
    : `'${process.execPath.replaceAll("'", "'\\''")}'`;
  const command = `${node} --input-type=module -e "import('data:text/javascript;base64,${payload}')" \${eval.parent}`;
  if (process.platform === "win32" && command.length > 8000) {
    throw new Error("Isolated dependency setup exceeds the Windows command-line limit.");
  }
  return command;
}

export async function isolatedSetup(contentRoot, plugin, skillDirs) {
  const manifest = join(contentRoot, "tests", plugin, "isolated-dependencies.json");
  if (!optionalStat(manifest)) return undefined;
  assertInside(contentRoot, manifest);
  assertPlainTree(manifest);
  const dependencies = JSON.parse(readFileSync(manifest, "utf8"));
  if (!dependencies || Array.isArray(dependencies) || typeof dependencies !== "object"
      || Object.keys(dependencies).length === 0) {
    throw new Error(`Expected a nonempty skill-to-dependency mapping: ${manifest}`);
  }
  const skillsDir = join(contentRoot, "plugins", plugin, "skills");
  assertInside(contentRoot, skillsDir);
  for (const skill of skillDirs) assertName(skill);
  for (const [skill, names] of Object.entries(dependencies)) {
    assertName(skill);
    if (!skillDirs.includes(skill) || !Array.isArray(names) || names.length === 0
        || names.some(name => typeof name !== "string" || name === skill)
        || new Set(names).size !== names.length) {
      throw new Error(`Invalid isolated dependencies for ${plugin}/${skill}`);
    }
    dependencySources(skillsDir, names);
  }

  const require = trustedRequire();
  const vally = await import(pathToFileURL(require.resolve("@microsoft/vally")).href);
  const { parseDocument } = require("yaml");
  const commands = {};
  for (const skill of skillDirs) {
    const evalFile = join(contentRoot, "tests", plugin, skill, "eval.yaml");
    if (skill.startsWith("agent.") || !optionalStat(evalFile)) continue;
    const raw = readFileSync(evalFile, "utf8");
    if (vally.hasParamPlaceholders(raw)) {
      throw new Error(`Isolated dependency setup requires non-parameterized evals: ${evalFile}`);
    }
    const { spec } = await vally.loadEvalWithParams(evalFile);
    if (typeof spec.environment === "string") {
      throw new Error(`Isolated dependency setup requires inline, non-parameterized environments: ${evalFile}`);
    }
    const root = spec.environment ?? {};
    for (const stimulus of spec.stimuli) {
      if (typeof stimulus.environment === "string") {
        throw new Error(`Isolated dependency setup requires inline stimulus environments: ${evalFile}`);
      }
      // Keep Vally's root/stimulus duplicate-command diagnostics even though
      // root commands become dispatch entries in the generated variant.
      vally.mergeResolvedEnvironments(root, stimulus.environment ?? {});
    }
    commands[skill] = root.commands ?? [];
  }
  for (const skill of Object.keys(dependencies)) {
    if (!Object.hasOwn(commands, skill)) throw new Error(`Missing consumer eval for ${plugin}/${skill}`);
  }

  const moduleUrl = JSON.stringify(import.meta.url);
  const stage = setupCommand(`
    const { stageDependencies } = await import(${moduleUrl});
    const dependencies = ${JSON.stringify(dependencies)};
    const evals = ${JSON.stringify(Object.keys(commands))};
    if (!evals.includes(process.argv[1])) throw new Error('Unknown isolated eval: ' + process.argv[1]);
    if (Object.hasOwn(dependencies, process.argv[1])) {
      stageDependencies(${JSON.stringify(skillsDir)}, dependencies[process.argv[1]]);
    }
  `);
  const maxCommands = Math.max(0, ...Object.values(commands).map(list => list.length));
  const dispatch = Array.from({ length: maxCommands }, (_, index) => setupCommand(`
    import { spawnSync } from 'node:child_process';
    const commands = ${JSON.stringify(commands)};
    const command = commands[process.argv[1]]?.[${index}];
    if (command !== undefined) {
      const result = spawnSync(command, { shell: true, stdio: 'inherit', windowsHide: true });
      if (result.error) throw result.error;
      if (result.signal) throw new Error('Root setup command terminated by ' + result.signal);
      process.exitCode = result.status;
    }
  `));
  return {
    inject(text) {
      const doc = parseDocument(text);
      if (doc.errors.length) throw doc.errors[0];
      const selected = doc.get("evals").toJSON();
      const paths = Object.keys(commands).map(skill => `tests/${plugin}/${skill}/eval.yaml`);
      const all = ["tests/*/!(agent.*)/eval.yaml", `tests/${plugin}/!(agent.*)/eval.yaml`];
      if (selected.length === 1 && all.includes(selected[0])) {
        doc.set("evals", paths);
      } else if (!selected.every(path => paths.includes(path))) {
        throw new Error("Isolated dependencies require canonical eval globs or explicit plugin eval paths.");
      }
      // The setup command interpolates eval.parent as a shell argument. Limit
      // the generated experiment to validated directory names, not arbitrary
      // user-supplied globs that could introduce shell metacharacters.
      const skilled = doc.getIn(["variants", "skilled", "environment", "skills"])?.toJSON();
      if (JSON.stringify(skilled) !== JSON.stringify(["plugins/${eval.grandparent}/skills/${eval.parent}"])) {
        throw new Error("Isolated dependencies require the canonical single-target skilled variant.");
      }
      if (doc.hasIn(["variants", "skilled", "environment", "commands"])) {
        throw new Error("Isolated dependencies cannot replace experiment-authored skilled commands.");
      }
      const vary = doc.get("vary").toJSON();
      if (!vary.includes("/environment/commands")) vary.push("/environment/commands");
      doc.set("vary", vary);
      doc.setIn(["variants", "skilled", "environment", "commands"], [stage, ...dispatch]);
      return doc.toString({ lineWidth: 0 });
    },
  };
}
