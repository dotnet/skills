import { cpSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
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

export function readIsolatedDependencies(contentRoot, plugin, skillDirs) {
  const manifest = join(contentRoot, "tests", plugin, "isolated-dependencies.json");
  if (!optionalStat(manifest)) return {};
  assertInside(contentRoot, manifest);
  assertPlainTree(manifest);
  const dependencies = JSON.parse(readFileSync(manifest, "utf8"));
  if (!dependencies || Array.isArray(dependencies) || typeof dependencies !== "object"
      || Object.keys(dependencies).length === 0) {
    throw new Error(`Expected a nonempty skill-to-dependency mapping: ${manifest}`);
  }
  const skillsDir = join(contentRoot, "plugins", plugin, "skills");
  assertInside(contentRoot, skillsDir);
  for (const [skill, names] of Object.entries(dependencies)) {
    assertName(skill);
    if (!skillDirs.includes(skill) || skill.startsWith("agent.")
        || !optionalStat(join(contentRoot, "tests", plugin, skill, "eval.yaml"))?.isFile()) {
      throw new Error(`Unknown isolated dependency consumer eval: ${plugin}/${skill}`);
    }
    if (!Array.isArray(names) || names.length === 0
        || names.some(name => typeof name !== "string" || name === skill)
        || new Set(names).size !== names.length) {
      throw new Error(`Invalid isolated dependencies for ${plugin}/${skill}`);
    }
    for (const name of names) assertName(name);
  }
  return dependencies;
}

export async function injectIsolatedSetup(text, contentRoot, plugin, skillDirs, dependencies, evalPaths, out) {
  const keys = Object.keys(dependencies);
  if (keys.length === 0) return text;
  const pathFor = skill => `tests/${plugin}/${skill}/eval.yaml`;
  if (evalPaths && !keys.some(skill => evalPaths.includes(pathFor(skill)))) return text;
  const require = trustedRequire();
  const { parseDocument } = require("yaml");
  const doc = parseDocument(text);
  if (doc.errors.length) throw doc.errors[0];
  const configured = doc.get("evals")?.toJSON();
  const available = skillDirs.filter(skill => !skill.startsWith("agent.")
    && optionalStat(join(contentRoot, pathFor(skill)))?.isFile());
  const all = ["tests/*/!(agent.*)/eval.yaml", `tests/${plugin}/!(agent.*)/eval.yaml`];
  const canonical = configured?.length === 1 && all.includes(configured[0]);
  if (!canonical && (!Array.isArray(configured) || !configured.every(path => available.some(skill => pathFor(skill) === path)))) {
    throw new Error("Isolated dependencies require canonical eval globs or explicit plugin eval paths.");
  }
  const selected = available.filter(skill =>
    (canonical || configured.includes(pathFor(skill))) && (!evalPaths || evalPaths.includes(pathFor(skill))));
  if (evalPaths && !evalPaths.every(path => selected.some(skill => pathFor(skill) === path))) {
    throw new Error("Selected evals must exist in the experiment and have matching skills.");
  }
  const skillsDir = join(contentRoot, "plugins", plugin, "skills");
  const selectedDependencies = Object.fromEntries(selected.filter(skill => Object.hasOwn(dependencies, skill))
    .map(skill => [skill, dependencies[skill]]));
  if (Object.keys(selectedDependencies).length === 0) return text;
  if (dirname(out) !== contentRoot) {
    throw new Error("Generated dependency experiments must be written at --content-root, beside tests/ and plugins/.");
  }
  for (const names of Object.values(selectedDependencies)) dependencySources(skillsDir, names);

  const vally = await import(pathToFileURL(require.resolve("@microsoft/vally")).href);
  const commands = Object.create(null);
  for (const skill of selected) {
    assertName(skill);
    const evalFile = join(contentRoot, pathFor(skill));
    const raw = readFileSync(evalFile, "utf8");
    if (vally.hasParamPlaceholders(raw)) {
      throw new Error(`Isolated dependency setup requires non-parameterized evals: ${evalFile}`);
    }
    const { spec } = await vally.loadEvalWithParams(evalFile);
    if (typeof spec.environment === "string") {
      throw new Error(`Isolated dependency setup requires inline, non-parameterized environments: ${evalFile}`);
    }
    const root = spec.environment ?? {};
    if (root.commands && new Set(root.commands).size !== root.commands.length) {
      throw new Error(`Duplicate root setup commands cannot be dispatched without changing trial setup: ${evalFile}`);
    }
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
  const moduleUrl = JSON.stringify(import.meta.url);
  const stage = setupCommand(`
    const { stageDependencies } = await import(${moduleUrl});
    const dependencies = JSON.parse(${JSON.stringify(JSON.stringify(selectedDependencies))});
    const evals = ${JSON.stringify(Object.keys(commands))};
    if (!evals.includes(process.argv[1])) throw new Error('Unknown isolated eval: ' + process.argv[1]);
    if (Object.hasOwn(dependencies, process.argv[1])) {
      stageDependencies(${JSON.stringify(skillsDir)}, dependencies[process.argv[1]]);
    }
  `);
  const maxCommands = Math.max(0, ...Object.values(commands).map(list => list.length));
  const commandTable = `${out}.commands.json`;
  const dispatch = Array.from({ length: maxCommands }, (_, index) => {
    const lookup = `
      import { readFileSync } from 'node:fs';
      const commands = JSON.parse(readFileSync(${JSON.stringify(commandTable)}, 'utf8'));
      const skill = process.argv[1];
      if (!Object.hasOwn(commands, skill)) throw new Error('Unknown isolated eval: ' + skill);
      const command = commands[skill][${index}];
    `;
    if (process.platform !== "win32") {
      // Replace the wrapper with the same shell invocation Vally uses for
      // an unwrapped command, so the timeout targets the same process.
      const read = setupCommand(`${lookup} process.stdout.write(command ?? '');`);
      return `setup_command=$(${read}) && exec /bin/sh -c "$setup_command"`;
    }
    return setupCommand(`
      import { spawnSync } from 'node:child_process';
      ${lookup}
      if (command !== undefined) {
        const result = spawnSync(command, { shell: true, stdio: 'inherit', windowsHide: true });
        if (result.error) throw result.error;
        if (result.signal) throw new Error('Root setup command terminated by ' + result.signal);
        process.exitCode = result.status;
      }
    `);
  });
  // The setup command interpolates eval.parent into a shell argument. Emit
  // only paths with validated directory names, never user-supplied globs.
  doc.set("evals", selected.map(pathFor));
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
  const experiment = doc.toString({ lineWidth: 0 });
  if (maxCommands > 0) writeFileSync(commandTable, JSON.stringify(commands));
  return experiment;
}
