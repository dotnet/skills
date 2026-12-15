'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const sourceFile = path.join(__dirname, 'src', 'DiscountRules.cs');
const testProject = path.join(__dirname, 'tests', 'DiscountRules.Tests.csproj');
const original = fs.readFileSync(sourceFile, 'utf8');

const dotnet = (...args) => {
  const result = spawnSync('dotnet', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) {
    throw result.error;
  }
  return { code: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
};

const fail = (message, output, exitCode = 1) => {
  console.error(message);
  if (output) {
    console.error(output);
  }
  process.exitCode = exitCode;
  throw new Error(message);
};

const expectKilled = (oldText, newText, label) => {
  if (!original.includes(oldText)) {
    fail(`mutation source not found: ${oldText}`);
  }
  fs.writeFileSync(sourceFile, original.replace(oldText, () => newText), 'utf8');

  const build = dotnet('build', testProject, '--nologo', '-v:q');
  if (build.code !== 0) {
    fail('Build failed for mutation: ' + label, build.output);
  }

  const run = dotnet('run', '--project', testProject, '--no-build');
  if (run.code === 0) {
    fail(`Mutation survived: ${label}`);
  }
  if (!run.output.includes('=== TEST EXECUTION SUMMARY ===') || !/Failed: [1-9][0-9]*/.test(run.output)) {
    fail(`Mutation test infrastructure failed for ${label} (exit code ${run.code}).`, run.output, run.code);
  }
};

try {
  const baseline = dotnet('run', '--project', testProject);
  if (baseline.code !== 0) {
    fail('Baseline test run failed.', baseline.output);
  }

  expectKilled('string.IsNullOrWhiteSpace(code)', 'string.IsNullOrEmpty(code)', 'whitespace guard');
  expectKilled('code.ToUpperInvariant() switch', 'code switch', 'case normalization');
  expectKilled('Math.Max(0m, subtotal - 5m)', 'subtotal - 5m', 'FLAT5 floor');
  expectKilled('subtotal < 0', 'subtotal < -1m', 'negative subtotal guard');
  expectKilled(
    '_ => throw new ArgumentException("Unknown discount code.", nameof(code))',
    '_ => subtotal',
    'unknown code rejection');
} catch (error) {
  if (!process.exitCode) {
    console.error(error);
    process.exitCode = 1;
  }
} finally {
  fs.writeFileSync(sourceFile, original, 'utf8');
}
