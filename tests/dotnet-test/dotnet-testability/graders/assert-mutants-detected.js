// Staged only for grading.
// Usage: node assert-mutants-detected.js --tests <test.csproj> [--timeout <seconds>]
//          --mutant <name>:<source-dir>=<fallback-dir> [--mutant ...]
// Proves that the workspace's own tests catch each regression. For every --mutant the workspace is copied
// without build output or grader files and <source-dir> is regressed:
//   1. a targeted transform of the CANDIDATE's own source (it keeps the candidate's signatures), and
//   2. only if that transform does not apply or does not compile with the candidate's tests, the shipped
//      <fallback-dir> copy, provided the candidate's tests compile against it.
// Names: reset-to-null (disposal assigns null instead of restoring), real-delay (a TimeProvider-driven
// Task.Delay uses wall-clock time), immediate (the awaited delay is removed).
// A test project that does not compile against a mutant never counts as detection.
//   detected:     a test fails against the mutant; a timeout counts only for real-delay, and only when the
//                 unmodified copy finishes within the same budget.
//   survived:     all executed tests pass against the mutant.                          -> exit 1
//   inconclusive: no mutant of this kind compiles with the candidate's tests, or the unmodified
//                 copy fails or times out.                                             -> exit 2
// Exit 0 only when every mutant is detected.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const skipNames = new Set(['bin', 'obj', 'TestResults', '.git', '.grading', '.eval', '.vs', 'node_modules']);

const replaceAll = (source, pattern, replacement) => {
  const next = source.replace(pattern, replacement);
  return next === source ? undefined : next;
};

const transforms = {
  'reset-to-null': source => {
    let changed = false;
    const result = source.replace(/(void\s+Dispose\s*\(\s*\)\s*)(=>[^;]*;|\{[\s\S]*?\n\s*\})/g, (match, head, body) => {
      const next = body.replace(/(\.Value\s*=\s*)[^;]+;/g, '$1null;');
      changed ||= next !== body;
      return head + next;
    });
    return changed ? result : undefined;
  },
  'real-delay': source => replaceAll(source, /Task\.Delay\(\s*([^,()]+(?:\([^()]*\))?)\s*,\s*[A-Za-z_][\w.]*\s*,\s*([^,()]+)\s*\)/g, 'Task.Delay($1, $2)'),
  immediate: source => replaceAll(source, /await\s+Task\.Delay\([^;]*\)\s*;/g, ''),
};
const timeoutDetects = new Set(['real-delay']);

function parseArgs(argv) {
  const options = { tests: undefined, mutants: [], timeoutSeconds: 120 };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!value) throw new Error(`missing value for ${flag}`);
    if (flag === '--tests') options.tests = value;
    else if (flag === '--timeout') options.timeoutSeconds = Number(value);
    else if (flag === '--mutant') {
      const match = /^([a-z-]+):([^=]+)=(.+)$/.exec(value);
      if (!match || !transforms[match[1]]) throw new Error(`--mutant expects <${Object.keys(transforms).join('|')}>:<source-dir>=<fallback-dir>, got '${value}'`);
      options.mutants.push({ name: match[1], target: match[2], fallback: match[3] });
    } else throw new Error(`unknown argument ${flag}`);
  }
  if (!options.tests || !options.mutants.length) throw new Error('need --tests and at least one --mutant');
  return options;
}

function copyTree(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else if (entry.isFile()) fs.copyFileSync(from, to);
  }
}

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (skipNames.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : full.endsWith('.cs') ? [full] : [];
  });
}

const env = { ...process.env, DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', MSBUILDTERMINALLOGGER: 'false' };
const tail = text => text.trim().split(/\r?\n/).slice(-20).join('\n');

function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']);
  else process.kill(-child.pid, 'SIGKILL');
}

function runDotnet(cwd, args, timeoutMs) {
  return new Promise(resolve => {
    const child = spawn('dotnet', args, { cwd, env, detached: process.platform !== 'win32' });
    let output = '';
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs) : undefined;
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', error => { clearTimeout(timer); resolve({ status: null, output: String(error), timedOut }); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, output, timedOut }); });
  });
}

// Builds the test project and runs it once. kind 'build-failed' carries whether any compile error exists.
async function buildAndTest(root, tests, timeoutMs) {
  const build = await runDotnet(root, ['build', tests, '-v:q', '--nologo', '-nodeReuse:false', '-p:UseSharedCompilation=false']);
  if (build.status !== 0) return { kind: 'build-failed', compileErrors: /error CS\d+/.test(build.output), detail: tail(build.output) };
  const run = await runDotnet(root, ['test', tests, '--no-build', '--nologo'], timeoutMs);
  if (run.timedOut) return { kind: 'timeout' };
  const executed = /\btotal:\s*(\d+)/i.exec(run.output);
  const failed = /\bfailed:\s*(\d+)/i.exec(run.output);
  if (run.status === 0) {
    if (!executed || Number(executed[1]) === 0) return { kind: 'error', detail: `no executed tests reported\n${tail(run.output)}` };
    return { kind: 'passed', detail: `${executed[1]} tests pass` };
  }
  if (failed && Number(failed[1]) > 0) return { kind: 'failed', detail: `${failed[1]} test(s) fail` };
  return { kind: 'error', detail: `test run exited ${run.status}\n${tail(run.output)}` };
}

function freshCopy(workspace) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mutant-')));
  copyTree(workspace, root);
  return root;
}

function removeTree(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.error(`warning: could not remove ${root}: ${e.message}`);
  }
}

// Returns the first attempt whose build succeeded; a transform or fallback whose build fails with compile errors is skipped.
async function attempt(workspace, label, tests, timeoutMs, regress) {
  const root = freshCopy(workspace);
  try {
    if (!regress(root)) return { kind: 'not-applicable', label };
    const result = await buildAndTest(root, tests, timeoutMs);
    return { ...result, label };
  } finally {
    removeTree(root);
  }
}

async function evaluate(workspace, { name, target, fallback }, tests, timeoutMs) {
  const derived = await attempt(workspace, 'candidate-derived', tests, timeoutMs, root => {
    const files = sourceFiles(path.join(root, target));
    const changed = files.filter(file => {
      const next = transforms[name](fs.readFileSync(file, 'utf8'));
      if (next !== undefined) fs.writeFileSync(file, next);
      return next !== undefined;
    });
    return changed.length > 0;
  });
  const usable = result => !['not-applicable', 'build-failed'].includes(result.kind);
  let chosen = derived;
  if (!usable(derived)) {
    const shipped = await attempt(workspace, 'shipped', tests, timeoutMs, root => {
      const source = path.resolve(workspace, fallback);
      if (!fs.existsSync(source)) throw new Error(`fallback mutant '${fallback}' not found`);
      fs.rmSync(path.join(root, target), { recursive: true, force: true });
      copyTree(source, path.join(root, target));
      return true;
    });
    if (!usable(shipped)) {
      return { kind: 'inconclusive', detail: `no ${name} mutant compiles with the workspace tests (candidate-derived: ${derived.kind}; shipped: ${shipped.kind}${shipped.detail ? `\n${shipped.detail}` : ''})` };
    }
    chosen = shipped;
  }
  if (chosen.kind === 'timeout') {
    return timeoutDetects.has(name)
      ? { kind: 'detected', detail: `${chosen.label}: tests did not finish within ${timeoutMs / 1000}s` }
      : { kind: 'inconclusive', detail: `${chosen.label}: tests did not finish within ${timeoutMs / 1000}s, which only proves detection for real-delay` };
  }
  if (chosen.kind === 'failed') return { kind: 'detected', detail: `${chosen.label}: ${chosen.detail}` };
  if (chosen.kind === 'passed') return { kind: 'survived', detail: `${chosen.label}: ${chosen.detail} against the mutant` };
  return { kind: 'inconclusive', detail: `${chosen.label}: ${chosen.detail}` };
}

async function main() {
  const { tests, mutants, timeoutSeconds } = parseArgs(process.argv.slice(2));
  const workspace = process.cwd();
  const timeoutMs = timeoutSeconds * 1000;

  const baselineRoot = freshCopy(workspace);
  let baseline;
  try {
    baseline = await buildAndTest(baselineRoot, tests, timeoutMs);
  } finally {
    removeTree(baselineRoot);
  }
  if (baseline.kind !== 'passed') {
    console.error(`inconclusive: the unmodified workspace tests did not pass within ${timeoutSeconds}s (${baseline.kind}${baseline.detail ? `: ${baseline.detail}` : ''})`);
    process.exit(2);
  }

  let survived = false;
  let inconclusive = false;
  for (const mutant of mutants) {
    let result;
    try {
      result = await evaluate(workspace, mutant, tests, timeoutMs);
    } catch (e) {
      result = { kind: 'inconclusive', detail: `grader error: ${e.message}` };
    }
    console.error(`${result.kind}: ${mutant.name}: ${result.detail}`);
    survived ||= result.kind === 'survived';
    inconclusive ||= result.kind === 'inconclusive';
  }
  if (inconclusive) process.exit(2);
  if (survived) {
    console.error('the workspace tests do not catch every mutant');
    process.exit(1);
  }
  console.log('the workspace tests detect every mutant');
}

main();
