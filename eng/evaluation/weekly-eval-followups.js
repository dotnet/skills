const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { buildReport, isoWeekKey } = require('./weekly-eval-insights.js');

const MAX_ISSUES = 5;
const MAX_PAGES = 20;
const HIGH = ['completion-regression', 'regression', 'activation-contract-failed'];
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const TARGET = /^(?:agent\.)?[a-z0-9][a-z0-9-]{0,99}$/;
const SHA = /^[a-f0-9]{40}$/;

function sourcePath(plugin, skill) {
  return skill.startsWith('agent.')
    ? `plugins/${plugin}/agents/${skill.slice(6)}.agent.md`
    : `plugins/${plugin}/skills/${skill}/`;
}

function sourceFile(directory) {
  return directory.endsWith('/') ? `${directory}SKILL.md` : directory;
}

function mentionsPath(text, path) {
  const escaped = path.replace(/\/$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_.-])${escaped}(?=$|[^A-Za-z0-9_.-])`).test(text);
}

async function boundedList(method, parameters, maxPages = MAX_PAGES) {
  const items = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const { data } = await method({ ...parameters, per_page: 100, page });
    if (!Array.isArray(data)) throw new Error('Invalid tracking response');
    items.push(...data);
    if (data.length < 100) return items;
  }
  throw new Error('Tracking scan limit reached; refusing incomplete deduplication');
}

function findingsFromDashboard(
  dashboard, windowEnd, exists = fs.existsSync, onMissingSource = () => {},
) {
  if (!dashboard || !Array.isArray(dashboard.entries) || dashboard.entries.length > 100000) {
    throw new Error('Invalid official dashboard');
  }
  const report = buildReport({ dashboard, workflowRuns: [], windowEnd });
  return report.current.skillFocus.skills
    .filter(skill => HIGH.includes(skill.issue))
    .sort((a, b) => HIGH.indexOf(a.issue) - HIGH.indexOf(b.issue)
      || `${a.plugin}/${a.skill}`.localeCompare(`${b.plugin}/${b.skill}`))
    .flatMap(skill => {
      if (!SLUG.test(skill.plugin) || !TARGET.test(skill.skill)) {
        throw new Error('Invalid finding identity');
      }
      const directory = sourcePath(skill.plugin, skill.skill);
      if (!exists(sourceFile(directory))) {
        onMissingSource(`${skill.plugin}/${skill.skill}`, sourceFile(directory));
        return [];
      }
      const identity = `${skill.plugin}/${skill.skill}`;
      const key = createHash('sha256').update(`${identity}:${skill.issue}`).digest('hex');
      return [{
        identity, directory, issue: skill.issue, nextStep: skill.nextStep,
        marker: `<!-- weekly-eval-high:v1:${key} -->`,
        evidence: skill.issue === 'completion-regression'
          ? { completionRegressionResults: skill.completionRegressionResults }
          : { affectedPairs: skill.affectedPairs, pairCount: skill.pairCount, ...skill.examplePair },
      }];
    });
}

async function fileFindings({ github, context, findings, reportUrl, dataSha, weekKey }) {
  const { owner, repo } = context.repo;
  const url = new URL(reportUrl);
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)
    || !Number.isSafeInteger(context.runId) || context.runId <= 0
    || !SHA.test(dataSha) || !/^\d{4}-W\d{2}$/.test(weekKey)
    || url.origin !== 'https://github.com' || url.username || url.password || url.search
    || !url.pathname.startsWith(`/${owner}/${repo}/issues/`)
    || !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9]\d*$/.test(url.pathname)
    || !/^#issuecomment-[1-9]\d*$/.test(url.hash)) {
    throw new Error('Invalid follow-up publication context');
  }
  // Validate the entire batch before any GitHub reads or writes.
  for (const finding of findings) {
    const [plugin, skill, ...extra] = finding.identity.split('/');
    const key = createHash('sha256').update(`${finding.identity}:${finding.issue}`).digest('hex');
    if (!SLUG.test(plugin) || !TARGET.test(skill) || extra.length
      || !HIGH.includes(finding.issue)
      || finding.directory !== sourcePath(plugin, skill)
      || finding.marker !== `<!-- weekly-eval-high:v1:${key} -->`
      || typeof finding.nextStep !== 'string'
      || /[<>&@\r\n]/.test(finding.nextStep)
      || finding.nextStep.length > 300
      || !finding.evidence || JSON.stringify(finding.evidence).length > 2000
      || /[<>&@\r\n`\u202a-\u202e\u2066-\u2069]/.test(JSON.stringify(finding.evidence))) {
      throw new Error('Invalid follow-up finding');
    }
  }
  if (findings.length === 0) return { created: 0, tracked: 0, deferred: 0 };
  const issues = await boundedList(github.rest.issues.listForRepo, {
    owner, repo, state: 'all',
  });
  const pulls = await boundedList(github.rest.pulls.list, {
    owner, repo, state: 'open',
  }, 1);
  if (pulls.length > 50) throw new Error('Open PR scan limit reached');
  const changedPaths = [];
  for (const pull of pulls) {
    const files = await boundedList(github.rest.pulls.listFiles, {
      owner, repo, pull_number: pull.number,
    }, 5);
    changedPaths.push(...files.map(file => file.filename));
  }
  const result = { created: 0, tracked: 0, deferred: 0 };
  const seen = new Set();
  for (const finding of findings) {
    const evaluationDirectory = `tests/${finding.identity}/`;
    const tracked = seen.has(finding.marker) || issues.some(issue =>
      !issue.pull_request && (
        (issue.user?.login === 'github-actions[bot]' && (issue.body || '').includes(finding.marker))
        || (issue.state === 'open' && [finding.directory, evaluationDirectory]
          .some(target => mentionsPath(`${issue.title}\n${issue.body}`, target)))
      )) || changedPaths.some(file => file.startsWith(finding.directory)
        || file.startsWith(evaluationDirectory));
    seen.add(finding.marker);
    if (tracked) { result.tracked += 1; continue; }
    if (result.created >= MAX_ISSUES) { result.deferred += 1; continue; }
    await github.rest.issues.create({
      owner, repo,
      title: `[Weekly eval][High] Investigate ${finding.identity}: ${finding.issue}`,
      body: [
        finding.marker,
        `## High severity evaluation finding: ${finding.identity}`,
        '',
        `Signal: **${finding.issue}**. This is a triage priority, not proof of a skill defect.`,
        'High means a retained objective completion regression, a credible reverse preference,',
        'or a failed activation contract. Check the scenarios, graders, and harness before changing guidance.',
        '',
        `Source: \`${finding.directory}\``,
        `Originating report: ${reportUrl}`,
        `Reporting week: ${weekKey}`,
        `Publishing workflow: https://github.com/${owner}/${repo}/actions/runs/${context.runId}`,
        `Official evidence snapshot: https://github.com/${owner}/${repo}/blob/${dataSha}/data/skill-value.json`,
        '',
        'Recorded evidence:',
        '```json',
        JSON.stringify(finding.evidence, null, 2),
        '```',
        '',
        '## Next step',
        finding.nextStep,
        '',
        'Confirm the cause against the recorded model pair and evaluated revision. Make a focused fix',
        'only after diagnosis, and validate it with the relevant deterministic tests.',
      ].join('\n'),
    });
    result.created += 1;
  }
  return result;
}

async function publishFollowups({
  github, context, reportUrl, dataSha, windowEnd, runGit = execFileSync, exists,
}) {
  // The publisher records the report's snapshot, including on deduplicated reruns.
  if (!SHA.test(dataSha ?? '')) throw new Error('Official dashboard snapshot unavailable');
  if (typeof windowEnd !== 'string' || !Number.isFinite(Date.parse(windowEnd))) {
    throw new Error('Invalid evidence window end');
  }
  runGit('git', ['fetch', '--no-tags', '--depth=1', 'origin', dataSha], {
    stdio: 'pipe', timeout: 60000,
  });
  const raw = runGit('git', ['show', `${dataSha}:data/skill-value.json`], {
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30000,
  });
  const dashboard = JSON.parse(raw);
  const candidates = findingsFromDashboard(dashboard, windowEnd, () => true);
  const findings = [];
  let sourceUnavailable = 0;
  if (candidates.length > 0) {
    const { owner, repo } = context.repo;
    const repository = await github.rest.repos.get({ owner, repo });
    const defaultBranch = repository.data?.default_branch;
    if (typeof defaultBranch !== 'string' || defaultBranch.length === 0) {
      throw new Error('Default branch unavailable for source validation');
    }
    const commit = await github.rest.repos.getCommit({ owner, repo, ref: defaultBranch });
    const defaultSha = commit.data?.sha;
    if (!SHA.test(defaultSha ?? '')) {
      throw new Error('Default branch commit unavailable for source validation');
    }
    runGit('git', ['fetch', '--no-tags', '--depth=1', 'origin', defaultSha], {
      stdio: 'pipe', timeout: 60000,
    });
    for (const finding of candidates) {
      const file = sourceFile(finding.directory);
      const listed = runGit(
        'git', ['ls-tree', '--name-only', defaultSha, '--', file],
        { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 30000 },
      ).trim();
      if (listed === '') {
        sourceUnavailable += 1;
        continue;
      }
      if (listed !== file) throw new Error('Invalid default branch source validation result');
      if (!(exists ?? fs.existsSync)(file)) {
        throw new Error(
          `Finding source is unavailable in the workflow checkout but active on `
          + `the pinned default branch: ${finding.identity}`,
        );
      }
      findings.push(finding);
    }
  }
  const result = await fileFindings({
    github, context, findings, reportUrl, dataSha, weekKey: isoWeekKey(new Date(windowEnd)),
  });
  return { ...result, sourceUnavailable };
}

module.exports = { findingsFromDashboard, fileFindings, publishFollowups };
