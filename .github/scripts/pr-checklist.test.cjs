const test = require('node:test');
const assert = require('node:assert/strict');
const { MARKER, resolvePullRequests, renderChecklist, updateChecklist, updateChecklists } = require('./pr-checklist.cjs');

const repo = { owner: 'dotnet', repo: 'skills' };
const pr = {
  number: 562, state: 'open', user: { login: 'author' }, draft: false, mergeable: true,
  head: { sha: 'a'.repeat(40) }, base: { sha: 'b'.repeat(40) }, html_url: 'https://github.com/dotnet/skills/pull/562',
  body: '- [x] Tested\n- [ ] Documented',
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
    statuses: [{ ...success, created_at: '2026-01-02T00:00:00Z', target_url: run(2) }], checks: [
    { id: 1, name: 'evaluate / vally (old)', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', details_url: `${run(1)}/job/1`, status: 'completed', conclusion: 'failure' },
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
  const body = render({ pr: { ...pr, body: `- [ ] ${'_'.repeat(20000)}\n- [x] Short` },
    checks: Array.from({ length: 1000 }, (_, id) => ({ id, name: `check-${id}-${'_'.repeat(100)}`, status: 'queued' })) });
  assert.ok(body.length < 65536);
  assert.match(body, /1 unchecked of 2/);
  assert.match(body, /\[x\] Short/);
  assert.match(body, /1 task\(s\) omitted; see the \[PR description\]/);
  assert.match(body, /validation result\(s\) omitted/);
  assert.match(body, /\[x\] evaluation-status: success/);
  assert.match(body, /### Review/);
});

test('missing checks, unknown mergeability, and missing reviews remain unchecked', () => {
  const body = render({ pr: { ...pr, mergeable: null }, statuses: [], review: null });
  assert.match(body, /\[ \] Wait for validation/);
  assert.match(body, /\[ \] Wait for evaluation-status/);
  assert.match(body, /\[ \] Mergeability is still/);
  assert.match(body, /\[ \] Maintainer: review/);
});

test('does not count fenced sample checklists or reproduce untrusted author text', () => {
  const body = render({ pr: { ...pr, body: '```md\n- [ ] example\n```\n- [X] Done\n- [ ] @someone <script>bad</script>' },
    checks: [{ id: 1, name: 'bad\n- [x] @someone <script>`', status: 'queued' }] });
  assert.match(body, /1 unchecked of 2/);
  assert.doesNotMatch(body, /@someone|<script>|bad<\/script>/);
  assert.match(body, /&#64;someone &lt;script&gt;&#96;/);
});

function client(overrides = {}) {
  const writes = [];
  const reads = [];
  const rest = {
    pulls: { get: async () => ({ data: pr }), listFiles: 'files', list: 'prs' },
    checks: { listForRef: 'checks' },
    actions: { getWorkflowRun: async ({ run_id }) => {
      reads.push({ method: 'getWorkflowRun', run_id });
      if (!(run_id in (overrides.workflows ?? {}))) throw new Error('not found');
      return { data: { workflow_id: overrides.workflows[run_id] } };
    } },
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
      return ({ files: [{ filename: 'plugins/dotnet/skills/example/SKILL.md' }],
        checks: [], statuses: [success], comments: [], prs: [pr], ...overrides })[method];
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

test('looks up workflow identity before superseding evaluation jobs', async () => {
  const run = id => `https://github.com/dotnet/skills/actions/runs/${id}`;
  const statuses = [{ ...success, created_at: '2026-01-02T00:00:00Z', target_url: run(2) }];
  const checks = [
    { id: 1, name: 'evaluate / vally (same)', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', details_url: `${run(1)}/job/1`, status: 'completed', conclusion: 'failure' },
    { id: 3, name: 'evaluate / vally (other)', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', details_url: `${run(3)}/job/3`, status: 'completed', conclusion: 'failure' },
    { id: 4, name: 'evaluate / vally (lookup failed)', app: { slug: 'github-actions' }, started_at: '2026-01-01T00:00:00Z', details_url: `${run(4)}/job/4`, status: 'completed', conclusion: 'failure' },
  ];
  const run1 = client({ checks, statuses, workflows: { 1: 100, 2: 100, 3: 200 } });
  await updateChecklist(run1);
  const body = run1.writes[0].body;
  assert.doesNotMatch(body, /vally \(same\)/);
  assert.match(body, /\[ \] evaluate \/ vally \(other\): failure/);
  assert.match(body, /\[ \] evaluate \/ vally \(lookup failed\): failure/);
  assert.deepEqual(run1.reads.filter(read => read.method === 'getWorkflowRun').map(read => read.run_id).sort(), [1, 2, 3, 4]);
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
  assert.deepEqual(unrelated.reads.map(read => read.method), ['files', 'comments']);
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
  c.github.rest.pulls.get = async () => ({ data: calls++ === 0 ? pr : { ...pr, draft: true, mergeable: false, body: '- [ ] New task' } });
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
  for (const [login, type, association, allowed] of [
    ['author', 'User', 'NONE', true], ['maintainer', 'User', 'MEMBER', true],
    ['outsider', 'User', 'NONE', false], ['author', 'Bot', 'MEMBER', false],
  ]) {
    const c = client();
    c.context.eventName = 'issue_comment';
    c.context.payload = { issue: { number: pr.number, pull_request: {} },
      comment: { body: '/checklist\n', user: { login, type }, author_association: association } };
    assert.deepEqual(await resolvePullRequests(c), allowed ? [562] : []);
  }
});

test('ignores unrelated commands, issues, and closed PRs; routes PR and scheduled events', async () => {
  const c = client();
  c.context.eventName = 'issue_comment';
  c.context.payload = { issue: { number: 562 }, comment: { body: '/checklist' } };
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.payload.issue.pull_request = {};
  c.context.payload.comment.body = '/checklist-extra';
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.eventName = 'pull_request_target';
  c.context.payload = { pull_request: pr };
  assert.deepEqual(await resolvePullRequests(c), [562]);
  c.context.payload = { pull_request: { ...pr, state: 'closed' } };
  assert.deepEqual(await resolvePullRequests(c), []);
  c.context.eventName = 'schedule';
  c.context.payload = {};
  assert.deepEqual(await resolvePullRequests(c), [562]);
  assert.deepEqual(c.reads.at(-1), { method: 'prs', args: { ...repo, state: 'open', per_page: 100 } });
});
