const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MARKER, resolvePullRequests, groupPullRequests, renderChecklist, updateChecklist, updateChecklists } = require('./pr-checklist.cjs');

const repo = { owner: 'dotnet', repo: 'skills' };
const taskHtml = (text, checked = false) =>
  `<li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox"${checked ? ' checked=""' : ''}> ${text}</li>`;
const pr = {
  number: 562, state: 'open', user: { login: 'author' }, draft: false, mergeable: true,
  head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) }, html_url: 'https://github.com/dotnet/skills/pull/562',
  body: '- [x] Tested\n- [ ] Documented',
  body_html: `<ul>${taskHtml('Tested', true)}${taskHtml('Documented')}</ul>`,
};
const success = { id: 2, context: 'evaluation-status', state: 'success' };
const render = overrides => renderChecklist({ pr, checks: [], statuses: [success], review: 'APPROVED', unresolved: 0, ...overrides });

test('checklist shows pending author, validation, and review actions with exact-head eval guidance', () => {
  const body = render({ pr: { ...pr, draft: true, mergeable: false },
    checks: [{ id: 1, name: 'skill-check', status: 'completed', conclusion: 'failure' }],
    statuses: [{ ...success, state: 'pending' }], review: 'CHANGES_REQUESTED', unresolved: 2 });
  for (const text of ['[ ] Author: mark', '[ ] Author: resolve merge conflicts', '1 unchecked of 2',
    '[ ] Documented', '[x] Tested', '[ ] skill-check: failure', '[ ] evaluation-status: pending', '[ ] Author: address the requested review changes',
    '[ ] Address and resolve review conversations (2 unresolved)', `/evaluate ${pr.head.sha}`, '`/checklist`']) {
    assert.ok(body.includes(text), text);
  }
});

test('shows an unchecked result when a linked evaluation run cannot be inspected', async () => {
  const c = client({ statuses: [
    { id: 2, context: 'evaluation-status', state: 'success', created_at: '2026-01-02T13:00:00Z',
      target_url: 'https://github.com/dotnet/skills/actions/runs/10' },
  ], workflows: {
    10: { workflow_id: 100, path: '.github/workflows/evaluation.yml', head_sha: 'f'.repeat(40), run_started_at: '2026-01-02T10:00:00Z' },
  }, jobsErrors: [10] });
  const warnings = [];
  c.core.warning = message => warnings.push(message);
  await updateChecklist(c);
  assert.match(c.writes[0].body, /\[ \] evaluate \/ run 10 details unavailable/);
  assert.match(warnings[0], /job list unavailable/);
});

test('newest reruns and commit statuses win, with separate check app identities', () => {
  const body = render({ checks: [
    { id: 4, name: 'lint', app: { id: 1 }, check_suite: { id: 7 }, status: 'completed', conclusion: 'success' },
    { id: 1, name: 'lint', app: { id: 1 }, check_suite: { id: 7 }, status: 'completed', conclusion: 'failure' },
    { id: 3, name: 'lint', app: { id: 2 }, status: 'in_progress' },
    { id: 5, name: 'optional', status: 'completed', conclusion: 'skipped' },
  ], statuses: [{ ...success, id: 1, state: 'failure' }, success] });
  assert.match(body, /\[x\] lint: success/);
  assert.match(body, /\[ \] lint: in&#95;progress/);
  assert.match(body, /\[x\] optional: skipped/);
  assert.match(body, /\[x\] evaluation-status: success/);
  assert.doesNotMatch(body, /: failure/);
  assert.doesNotMatch(body, /\/evaluate /);
});

test('preserves same-named checks from different suites and excludes checklist jobs only', () => {
  const body = render({ checks: [
    { id: 1, name: 'discover', app: { id: 1, slug: 'github-actions' }, check_suite: { id: 10 }, status: 'completed', conclusion: 'failure' },
    { id: 2, name: 'discover', app: { id: 1, slug: 'github-actions' }, check_suite: { id: 11 }, status: 'completed', conclusion: 'skipped' },
    { id: 3, name: 'PR checklist / update', app: { id: 1, slug: 'github-actions' }, status: 'in_progress' },
    { id: 4, name: 'PR checklist / update', app: { id: 2, slug: 'other' }, status: 'completed', conclusion: 'failure' },
  ] });
  assert.match(body, /\[ \] discover: failure/);
  assert.match(body, /\[x\] discover: skipped/);
  assert.match(body, /\[ \] PR checklist \/ update: failure/);
  assert.doesNotMatch(body, /PR checklist \/ update: in&#95;progress/);
});

test('supersedes only older evaluation jobs from another run of the same workflow', () => {
  const run = id => `https://github.com/dotnet/skills/actions/runs/${id}`;
  const body = render({ runWorkflows: new Map([['1', 100], ['2', 100], ['3', 100], ['6', 200]]),
    runStartedAt: new Map([['1', '2026-01-01T00:00:00Z'], ['2', '2026-01-01T01:00:00Z'], ['3', '2026-01-03T00:00:00Z']]),
    statuses: [{ ...success, created_at: '2026-01-02T00:00:00Z', target_url: run(2) }], checks: [
    { id: 1, name: 'evaluate / vally (old)', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:30:00Z', details_url: `${run(1)}/job/1`, status: 'completed', conclusion: 'failure' },
    { id: 2, name: 'evaluate / vally (current)', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', details_url: `${run(2)}/job/2`, status: 'completed', conclusion: 'failure' },
    { id: 3, name: 'evaluate / vally (newer)', app: { slug: 'github-actions' }, started_at: '2026-01-03T00:00:00Z', details_url: `${run(3)}/job/3`, status: 'completed', conclusion: 'failure' },
    { id: 4, name: 'evaluate / vally (unknown)', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'failure' },
    { id: 5, name: 'unrelated', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', details_url: `${run(1)}/job/5`, status: 'completed', conclusion: 'failure' },
    { id: 6, name: 'evaluate / vally (other workflow)', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', details_url: `${run(6)}/job/6`, status: 'completed', conclusion: 'failure' },
    { id: 7, name: 'evaluate / vally (unidentified workflow)', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', details_url: `${run(7)}/job/7`, status: 'completed', conclusion: 'failure' },
  ] });
  assert.doesNotMatch(body, /vally \(old\)/);
  for (const name of ['current', 'newer', 'unknown', 'unrelated', 'other workflow', 'unidentified workflow']) assert.ok(body.includes(name), name);
});

test('keeps overlapping, unfinished, and later-completing evaluation jobs visible', () => {
  const run = id => `https://github.com/dotnet/skills/actions/runs/${id}`;
  const statusTime = '2026-01-02T10:20:00Z';
  const body = render({
    runWorkflows: new Map([['1', 100], ['2', 100], ['3', 100], ['4', 100]]),
    runStartedAt: new Map([['1', '2026-01-02T10:00:00Z'], ['2', '2026-01-02T10:10:00Z'], ['3', '2026-01-02T10:15:00Z']]),
    statuses: [{ ...success, created_at: statusTime, target_url: run(2) }],
    checks: [
      { id: 1, name: 'evaluate / vally (old)', app: { slug: 'github-actions' }, started_at: '2026-01-02T10:01:00Z', completed_at: '2026-01-02T10:05:00Z', details_url: `${run(1)}/job/1`, status: 'completed', conclusion: 'failure' },
      { id: 2, name: 'evaluate / vally (running)', app: { slug: 'github-actions' }, started_at: '2026-01-02T10:02:00Z', details_url: `${run(1)}/job/2`, status: 'in_progress' },
      { id: 3, name: 'evaluate / vally (late)', app: { slug: 'github-actions' }, started_at: '2026-01-02T10:03:00Z', completed_at: '2026-01-02T10:25:00Z', details_url: `${run(1)}/job/3`, status: 'completed', conclusion: 'failure' },
      { id: 4, name: 'evaluate / vally (newer)', app: { slug: 'github-actions' }, started_at: '2026-01-02T10:16:00Z', completed_at: '2026-01-02T10:18:00Z', details_url: `${run(3)}/job/4`, status: 'completed', conclusion: 'failure' },
      { id: 5, name: 'evaluate / vally (unknown start)', app: { slug: 'github-actions' }, started_at: '2026-01-02T10:01:00Z', completed_at: '2026-01-02T10:05:00Z', details_url: `${run(4)}/job/5`, status: 'completed', conclusion: 'failure' },
    ],
  });
  assert.doesNotMatch(body, /vally \(old\)/);
  for (const name of ['running', 'late', 'newer', 'unknown start']) assert.ok(body.includes(name), name);
});

test('shows failed suites without jobs but ignores indefinitely queued empty suites', () => {
  const body = render({ suites: [
    { id: 1, app: { name: 'GitHub Actions' }, status: 'completed', conclusion: 'action_required', latest_check_runs_count: 0 },
    { id: 2, app: { name: 'GitHub Actions' }, status: 'completed', conclusion: 'startup_failure', latest_check_runs_count: 0 },
    { id: 3, app: { name: 'Codecov' }, status: 'queued', conclusion: null, latest_check_runs_count: 0 },
    { id: 4, app: { name: 'Covered' }, status: 'completed', conclusion: 'failure', latest_check_runs_count: 1 },
  ] });
  assert.match(body, /\[ \] GitHub Actions check suite 1: action&#95;required/);
  assert.match(body, /\[ \] GitHub Actions check suite 2: startup&#95;failure/);
  assert.doesNotMatch(body, /Codecov|Covered/);
});

test('keeps same-named checks from different workflows visible without suite identity', () => {
  const run = id => `https://github.com/dotnet/skills/actions/runs/${id}`;
  const body = render({ checks: [
    { id: 1, name: 'gate', app: { id: 1, slug: 'github-actions' }, details_url: `${run(1)}/job/1`, status: 'completed', conclusion: 'failure' },
    { id: 2, name: 'gate', app: { id: 1, slug: 'github-actions' }, details_url: `${run(2)}/job/2`, status: 'completed', conclusion: 'success' },
    { id: 3, name: 'external', app: { id: 2 }, status: 'completed', conclusion: 'failure' },
    { id: 4, name: 'external', app: { id: 2 }, status: 'completed', conclusion: 'success' },
  ] });
  assert.match(body, /\[ \] gate: failure/);
  assert.match(body, /\[x\] gate: success/);
  assert.match(body, /\[ \] external: failure/);
  assert.match(body, /\[x\] external: success/);
});

test('keeps same-named checks from different workflows visible even when they share a suite ID', () => {
  const run = id => `https://github.com/dotnet/skills/actions/runs/${id}`;
  const app = { id: 1, slug: 'github-actions' };
  const body = render({ runWorkflows: new Map([['1', 100], ['2', 200], ['3', 300]]), checks: [
    { id: 1, name: 'gate', app, check_suite: { id: 9 }, details_url: `${run(1)}/job/1`, status: 'completed', conclusion: 'failure' },
    { id: 2, name: 'gate', app, check_suite: { id: 9 }, details_url: `${run(2)}/job/2`, status: 'completed', conclusion: 'success' },
    { id: 3, name: 'lint', app, check_suite: { id: 9 }, details_url: `${run(3)}/job/3`, status: 'completed', conclusion: 'failure' },
    { id: 4, name: 'lint', app, check_suite: { id: 9 }, details_url: `${run(3)}/job/4`, status: 'completed', conclusion: 'success' },
  ] });
  assert.match(body, /\[ \] gate: failure/);
  assert.match(body, /\[x\] gate: success/);
  assert.match(body, /\[x\] lint: success/);
  assert.doesNotMatch(body, /lint: failure/);
});

test('bounds escaped tasks and validation while retaining review and links', () => {
  const body = render({ pr: { ...pr, body: `- [ ] ${'_'.repeat(20000)}\n- [x] Short`,
    body_html: `<ul>${taskHtml('_'.repeat(20000))}${taskHtml('Short', true)}</ul>` },
    checks: Array.from({ length: 1000 }, (_, id) => ({ id, name: `check-${id}-${'_'.repeat(100)}`, status: 'queued' })) });
  assert.ok(body.length < 65536);
  assert.match(body, /1 unchecked of 2/);
  assert.match(body, /\[x\] Short/);
  assert.match(body, /1 task\(s\) omitted; see the \[PR description\]/);
  assert.match(body, /validation result\(s\) omitted/);
  assert.match(body, /\[x\] evaluation-status: success/);
  assert.match(body, /### Review/);
});

test('marks omitted validation results as requiring attention', () => {
  const checks = Array.from({ length: 400 }, (_, id) => ({
    id, name: `a-${String(id).padStart(3, '0')}-${'n'.repeat(80)}`, status: 'completed', conclusion: 'success',
  }));
  checks.push({ id: 401, name: 'z-hidden-failure', status: 'completed', conclusion: 'failure' });
  const body = render({ checks });
  assert.doesNotMatch(body, /z-hidden-failure/);
  assert.match(body, /- \[ \] \d+ validation result\(s\) omitted/);
});

test('uses GitHub-rendered task lists instead of code examples', () => {
  const body = render({ pr: { ...pr,
    body: 'Example:\n\n    - [ ] Not a task\n\n1. [ ] Ordered\n+ [ ] Plus\n- [ ] Parent\n  - [x] Child',
    body_html: `<pre><code>- [ ] Not a task</code></pre><ol>${taskHtml('Ordered')}</ol><ul>${taskHtml('Plus')}<li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox"> Parent<ul>${taskHtml('Child', true)}</ul></li></ul>`,
  } });
  assert.match(body, /3 unchecked of 4/);
  for (const text of ['[ ] Ordered', '[ ] Plus', '[ ] Parent', '[x] Child']) assert.ok(body.includes(text), text);
  assert.doesNotMatch(body, /Not a task/);
});

test('fails visibly when rendered task-list data is unavailable', () => {
  assert.throws(() => render({ pr: { ...pr, body_html: undefined } }), /rendered PR description \(body_html\)/);
});

test('missing checks, unknown mergeability, and missing reviews remain unchecked', () => {
  const body = render({ pr: { ...pr, mergeable: null }, statuses: [], review: null });
  assert.match(body, /\[ \] Wait for validation/);
  assert.match(body, /\[ \] Wait for evaluation-status/);
  assert.match(body, /\[ \] Mergeability is still/);
  assert.match(body, /\[ \] Maintainer: review/);
});

test('shows fork promotion guidance when the evaluation status is missing', () => {
  const body = render({ pr: { ...pr, head: { ...pr.head, repo: { full_name: 'author/skills' } },
    base: { ...pr.base, repo: { full_name: 'dotnet/skills' } } }, statuses: [] });
  assert.match(body, /maintainer must review and promote this fork change/);
  assert.doesNotMatch(body, /Wait for evaluation-status/);
});

test('does not count fenced sample checklists or reproduce untrusted author text', () => {
  const body = render({ pr: { ...pr, body: '```md\n- [ ] example\n```\n- [X] Done\n- [ ] @someone <script>bad</script>',
    body_html: `<pre><code>- [ ] example</code></pre><ul>${taskHtml('Done', true)}${taskHtml('@someone &lt;script&gt;bad&lt;/script&gt;')}</ul>` },
    checks: [{ id: 1, name: 'bad\n- [x] @someone <script>`', status: 'queued' }] });
  assert.match(body, /1 unchecked of 2/);
  assert.doesNotMatch(body, /@someone|<script>|bad<\/script>/);
  assert.match(body, /&#64;someone &lt;script&gt;&#96;/);
});

function client(overrides = {}) {
  const writes = [];
  const reads = [];
  const rest = {
    pulls: { get: async args => { reads.push({ method: 'pulls.get', args }); return { data: pr }; }, listFiles: 'files', list: 'prs' },
    checks: { listForRef: 'checks', listSuitesForRef: 'suites' },
    actions: { getWorkflowRun: async ({ run_id }) => {
      reads.push({ method: 'getWorkflowRun', run_id });
      if (!(run_id in (overrides.workflows ?? {}))) throw new Error('not found');
      return { data: overrides.workflows[run_id] };
    }, listJobsForWorkflowRun: 'jobs' },
    repos: { listCommitStatusesForRef: 'statuses' },
    issues: {
      listComments: 'comments',
      createComment: async args => writes.push({ kind: 'create', ...args }),
      updateComment: async args => writes.push({ kind: 'update', ...args }),
    },
  };
  const github = {
    rest,
    paginate: async (method, args) => {
      reads.push({ method, args });
      if (method === 'jobs' && (overrides.jobsErrors ?? []).includes(args.run_id)) {
        throw new Error('job list unavailable');
      }
      if (method === 'jobs') return (overrides.jobs ?? {})[args.run_id] ?? [];
      return ({ files: [{ filename: 'plugins/dotnet/skills/example/SKILL.md' }],
        checks: [], suites: [], statuses: [success], comments: [], prs: [pr], ...overrides })[method];
    },
    graphql: async (_query, args) => {
      reads.push({ method: 'graphql', args });
      return { repository: { pullRequest: { reviewDecision: 'APPROVED', reviewThreads: {
        nodes: [{ isResolved: true }], pageInfo: { hasNextPage: false, endCursor: null },
      } } } };
    },
  };
  return { github, writes, reads, context: { repo }, core: { info: () => {}, warning: () => {} }, number: pr.number };
}

test('uses rerun start time rather than creation time before superseding evaluation jobs', async () => {
  const run = id => `https://github.com/dotnet/skills/actions/runs/${id}`;
  const statuses = [{ ...success, created_at: '2026-01-02T13:00:00Z', target_url: run(2) }];
  const checks = [
    { id: 1, name: 'evaluate / vally (same, rerun)', app: { slug: 'github-actions' }, completed_at: '2026-01-02T12:30:00Z', details_url: `${run(1)}/job/1`, status: 'completed', conclusion: 'failure' },
    { id: 3, name: 'evaluate / vally (other)', app: { slug: 'github-actions' }, completed_at: '2026-01-01T00:30:00Z', details_url: `${run(3)}/job/3`, status: 'completed', conclusion: 'failure' },
    { id: 4, name: 'evaluate / vally (lookup failed)', app: { slug: 'github-actions' }, completed_at: '2026-01-01T00:30:00Z', details_url: `${run(4)}/job/4`, status: 'completed', conclusion: 'failure' },
  ];
  const c = client({ checks, statuses, workflows: {
    1: { workflow_id: 100, created_at: '2026-01-01T00:00:00Z', run_started_at: '2026-01-02T12:00:00Z' },
    2: { workflow_id: 100, created_at: '2026-01-02T10:00:00Z', run_started_at: '2026-01-02T10:00:00Z' },
    3: { workflow_id: 200, created_at: '2026-01-01T00:00:00Z', run_started_at: '2026-01-01T00:00:00Z' },
  } });
  await updateChecklist(c);
  const body = c.writes[0].body;
  assert.match(body, /\[ \] evaluate \/ vally \(same, rerun\): failure/);
  assert.match(body, /\[ \] evaluate \/ vally \(other\): failure/);
  assert.match(body, /\[ \] evaluate \/ vally \(lookup failed\): failure/);
  assert.deepEqual(c.reads.filter(read => read.method === 'getWorkflowRun').map(read => read.run_id).sort(), [1, 2, 3, 4]);
});

test('loads comment-triggered evaluation jobs linked to every status for the PR head', async () => {
  const runUrl = id => `https://github.com/dotnet/skills/actions/runs/${id}`;
  const statuses = [
    { id: 3, context: 'evaluation-status', state: 'success', created_at: '2026-01-02T13:00:00Z', target_url: runUrl(10) },
    { id: 2, context: 'evaluation-status', state: 'pending', created_at: '2026-01-02T12:00:00Z', target_url: runUrl(11) },
  ];
  const c = client({ statuses, workflows: {
    10: { workflow_id: 100, path: '.github/workflows/evaluation.yml', head_sha: 'f'.repeat(40), run_started_at: '2026-01-02T10:00:00Z' },
    11: { workflow_id: 100, path: '.github/workflows/evaluation.yml', head_sha: 'f'.repeat(40), run_started_at: '2026-01-02T11:00:00Z' },
  }, jobs: {
    10: [{ id: 101, name: 'evaluate / vally (older success)', status: 'completed', conclusion: 'success', completed_at: '2026-01-02T11:00:00Z' }],
    11: [
      { id: 111, name: 'evaluate / vally (newer failure)', status: 'completed', conclusion: 'failure', completed_at: '2026-01-02T12:30:00Z' },
      { id: 112, name: 'evaluate / vally (newer running)', status: 'in_progress', conclusion: null },
    ],
  } });
  await updateChecklist(c);
  const body = c.writes[0].body;
  assert.match(body, /\[x\] evaluation-status: success/);
  assert.match(body, /\[ \] evaluate \/ vally \(newer failure\): failure/);
  assert.match(body, /\[x\] evaluate \/ vally \(older success\): success/);
  assert.match(body, /\[ \] evaluate \/ vally \(newer running\): in&#95;progress/);
  assert.deepEqual(c.reads.filter(read => read.method === 'jobs').map(read => read.args.run_id), [10, 11]);
  for (const read of c.reads.filter(read => read.method === 'jobs')) {
    assert.equal(read.args.filter, 'latest');
    assert.equal(read.args.per_page, 100);
  }
});

test('creates a single checklist, updates only the bot-owned comment, and skips unchanged content', async () => {
  const first = client();
  await updateChecklist(first);
  assert.equal(first.writes.length, 1);
  assert.equal(first.writes[0].kind, 'create');
  const body = first.writes[0].body;
  const comments = [
    { id: 1, user: { login: 'author' }, body: MARKER },
    { id: 2, user: { login: 'github-actions[bot]' }, body: `${MARKER}\nold` },
  ];
  const second = client({ comments });
  await updateChecklist(second);
  assert.equal(second.writes.length, 1);
  assert.equal(second.writes[0].kind, 'update');
  assert.equal(second.writes[0].comment_id, 2);
  assert.equal(second.writes[0].body, body);
  const third = client({ comments: [{ ...comments[1], body }] });
  await updateChecklist(third);
  assert.deepEqual(third.writes, []);
  for (const read of first.reads.filter(read => ['checks', 'statuses'].includes(read.method))) {
    assert.equal(read.args.ref, pr.head.sha);
    assert.equal(read.args.per_page, 100);
  }
});

test('only skill or skill-test changes are in scope, including renamed files', async () => {
  const unrelated = client({ files: [{ filename: 'README.md' }] });
  await updateChecklist(unrelated);
  assert.deepEqual(unrelated.writes, []);
  assert.deepEqual(unrelated.reads.map(read => read.method), ['pulls.get', 'files', 'comments']);
  for (const file of [
    { filename: 'archive/old.md', previous_filename: 'plugins/dotnet/skills/old/SKILL.md' },
    { filename: 'tests/dotnet/example/eval.yaml' },
    { filename: 'archive/eval.yaml', previous_filename: 'tests/dotnet/example/eval.yaml' },
  ]) {
    const c = client({ files: [file] });
    await updateChecklist(c);
    assert.equal(c.writes.length, 1);
  }
});

test('marks only an existing bot checklist out of scope and avoids stale updates', async () => {
  const comments = [{ id: 1, user: { login: 'author' }, body: MARKER },
    { id: 2, user: { login: 'github-actions[bot]' }, body: `${MARKER}\nold` }];
  const c = client({ files: [{ filename: 'README.md' }], comments });
  await updateChecklist(c);
  assert.equal(c.writes.length, 1);
  assert.equal(c.writes[0].comment_id, 2);
  assert.match(c.writes[0].body, /out of scope/);
  const unchanged = client({ files: [{ filename: 'README.md' }], comments: [{ ...comments[1], body: c.writes[0].body }] });
  await updateChecklist(unchanged);
  assert.deepEqual(unchanged.writes, []);
  const stale = client({ files: [{ filename: 'README.md' }], comments });
  let calls = 0;
  stale.github.rest.pulls.get = async () => ({ data: calls++ === 0 ? pr : { ...pr, head: { sha: 'new' } } });
  await updateChecklist(stale);
  assert.deepEqual(stale.writes, []);
});

test('reads all review thread pages and reports unresolved threads', async () => {
  const c = client();
  const cursors = [];
  c.github.graphql = async (_query, args) => {
    cursors.push(args.cursor);
    return { repository: { pullRequest: { reviewDecision: 'REVIEW_REQUIRED', reviewThreads: {
      nodes: [{ isResolved: false }],
      pageInfo: { hasNextPage: !args.cursor, endCursor: args.cursor ? null : 'next' },
    } } } };
  };
  await updateChecklist(c);
  assert.deepEqual(cursors, [null, 'next']);
  assert.match(c.writes[0].body, /2 unresolved/);
});

test('does not publish stale-head or closed PR results', async () => {
  for (const current of [{ ...pr, head: { sha: 'b'.repeat(40) } }, { ...pr, base: { sha: 'new' } }, { ...pr, state: 'closed' }]) {
    const c = client();
    let calls = 0;
    c.github.rest.pulls.get = async () => ({ data: calls++ === 0 ? pr : current });
    await updateChecklist(c);
    assert.deepEqual(c.writes, []);
  }
});

test('renders current description, draft state, and mergeability after loading checks', async () => {
  const c = client();
  let calls = 0;
  c.github.rest.pulls.get = async () => ({ data: calls++ === 0 ? pr : { ...pr, draft: true, mergeable: false,
    body: '- [ ] New task', body_html: `<ul>${taskHtml('New task')}</ul>` } });
  await updateChecklist(c);
  assert.match(c.writes[0].body, /\[ \] Author: mark/);
  assert.match(c.writes[0].body, /\[ \] Author: resolve merge conflicts/);
  assert.match(c.writes[0].body, /\[ \] New task/);
  assert.doesNotMatch(c.writes[0].body, /Documented/);
});

test('batch reports failed PRs but continues with the remaining PRs', async () => {
  const c = client();
  const failures = [];
  const errors = [];
  c.core = { error: message => errors.push(message), setFailed: message => failures.push(message), info: () => {} };
  const visited = [];
  c.github.rest.pulls.get = async ({ pull_number }) => {
    visited.push(pull_number);
    if (pull_number === 1) throw new Error('API unavailable');
    return { data: pr };
  };
  await updateChecklists({ ...c, numbers: [1, 2] });
  assert.deepEqual(visited, [1, 2, 2]);
  assert.match(errors[0], /PR #1:.*API unavailable/s);
  assert.deepEqual(failures, ['Checklist updates failed for PRs: 1']);
  assert.equal(c.writes.length, 1);
});

test('API failures propagate rather than posting a success-shaped summary', async () => {
  const c = client();
  c.github.graphql = async () => { throw new Error('GitHub unavailable'); };
  await assert.rejects(updateChecklist(c), /GitHub unavailable/);
  assert.deepEqual(c.writes, []);
});

test('refresh command permits a fork author or collaborator but rejects others and bots', async () => {
  for (const [login, type, association, permission, allowed] of [
    ['author', 'User', 'NONE', null, true], ['maintainer', 'User', 'COLLABORATOR', null, true],
    ['member-with-access', 'User', 'MEMBER', 'write', true], ['member-admin', 'User', 'MEMBER', 'admin', true],
    ['member-with-read', 'User', 'MEMBER', 'read', false], ['member-without-access', 'User', 'MEMBER', 'none', false],
    ['outsider', 'User', 'NONE', null, false], ['author', 'Bot', 'COLLABORATOR', null, false],
  ]) {
    const c = client();
    c.github.rest.repos.getCollaboratorPermissionLevel = async ({ username }) => {
      assert.equal(username, login);
      return { data: { permission } };
    };
    c.context.eventName = 'issue_comment';
    c.context.payload = { issue: { number: pr.number, pull_request: {} },
      comment: { body: '/checklist\n', user: { login, type }, author_association: association } };
    assert.deepEqual(await resolvePullRequests(c), allowed ? [562] : []);
  }
});

test('permission lookup errors do not authorize a member', async () => {
  for (const status of [403, 404]) {
    const c = client();
    c.context.eventName = 'issue_comment';
    c.context.payload = { issue: { number: pr.number, pull_request: {} },
      comment: { body: '/checklist', user: { login: 'member', type: 'User' }, author_association: 'MEMBER' } };
    c.github.rest.repos.getCollaboratorPermissionLevel = async () => { throw Object.assign(new Error('permission unavailable'), { status }); };
    await assert.rejects(resolvePullRequests(c), /permission unavailable/);
  }
});

test('scheduled and manual refreshes use the same bounded shard for each PR', () => {
  const numbers = Array.from({ length: 1000 }, (_, i) => i + 1);
  const groups = groupPullRequests(numbers);
  assert.ok(groups.length <= 256);
  assert.deepEqual(groups.flatMap(group => group.prs).sort((a, b) => a - b), numbers);
  for (const number of numbers) {
    const manual = groupPullRequests([number])[0];
    assert.ok(groups.find(group => group.key === manual.key).prs.includes(number));
  }
});

test('checklist workflow uses a read-only PR signal and bounded trusted refreshes', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../workflows/pr-checklist.yml'), 'utf8');
  const triggers = workflow.match(/\non:\n([\s\S]*?)\npermissions:/)[1];
  assert.match(triggers, /^  issue_comment:/m);
  assert.match(triggers, /^  schedule:/m);
  assert.match(triggers, /^  workflow_run:/m);
  assert.doesNotMatch(triggers, /^  pull_request(?:_target)?:/m);
  assert.match(workflow, /groupPullRequests\(await resolvePullRequests\(\{ github, context \}\)\)/);
  assert.match(workflow, /group: pr-checklist-updates-\$\{\{ matrix\.group\.key \}\}/);
  assert.match(workflow, /numbers: JSON\.parse\(process\.env\.PR_NUMBERS\)/);
  const signal = fs.readFileSync(path.join(__dirname, '../workflows/pr-checklist-signal.yml'), 'utf8');
  assert.match(signal, /^name: PR checklist signal/m);
  assert.match(signal, /^  pull_request:/m);
  assert.match(signal, /^permissions: \{\}/m);
  assert.doesNotMatch(signal, /actions\/checkout|secrets\./);
});

test('unrelated comments cannot share the skill-coverage cancellation group', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../workflows/skill-coverage.yml'), 'utf8');
  const group = workflow.match(/concurrency:\s*\n  group: >-\n([\s\S]*?)\n  cancel-in-progress: true/)[1].replace(/\s+/g, ' ');
  const analyze = workflow.match(/  analyze:\s*\n    if: >-\n([\s\S]*?)\n    runs-on:/)[1].replace(/\s+/g, ' ');
  const command = analyze.match(/\(github\.event\.comment\.body == '[^']+' \|\| startsWith\(github\.event\.comment\.body, '[^']+'\) \|\| startsWith\(github\.event\.comment\.body, '[^']+'\)\)/)[0];
  assert.ok(group.includes(`github.event_name == 'issue_comment' && !${command} && format('ignored-{0}', github.run_id) ||`));
  assert.ok(group.includes('github.event.pull_request.number || github.event.issue.number || github.ref'));
});

test('ignores unrelated commands and resolves PR signal, scheduled, and manual refreshes', async () => {
  const c = client();
  c.context.eventName = 'issue_comment';
  c.context.payload = { issue: { number: 562 }, comment: { body: '/checklist' } };
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.payload.issue.pull_request = {};
  c.context.payload.comment.body = '/checklist-extra';
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.eventName = 'pull_request';
  c.context.payload = { pull_request: pr };
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.payload = { pull_request: { ...pr, state: 'closed' } };
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.eventName = 'workflow_run';
  c.context.payload = { workflow_run: { event: 'pull_request', head_repository: { full_name: 'author/skills' },
    head_branch: 'feature', head_sha: pr.head.sha, pull_requests: [] } };
  assert.deepEqual(await resolvePullRequests(c), [562]);
  assert.deepEqual(c.reads.at(-1), { method: 'prs', args: { ...repo, state: 'open', head: 'author:feature', per_page: 100 } });
  c.context.payload.workflow_run.head_sha = 'different';
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.payload.workflow_run.event = 'push';
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.payload.workflow_run.event = 'pull_request';
  c.context.payload.workflow_run.head_repository = null;
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.eventName = 'schedule';
  c.context.payload = {};
  assert.deepEqual(await resolvePullRequests(c), [562]);
  assert.deepEqual(c.reads.at(-1), { method: 'prs', args: { ...repo, state: 'open', per_page: 100 } });
});
