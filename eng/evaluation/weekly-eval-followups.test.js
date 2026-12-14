const test = require('node:test');
const assert = require('node:assert/strict');
const { findingsFromDashboard, fileFindings, publishFollowups } = require('./weekly-eval-followups.js');

const windowEnd = '2026-11-06T17:00:00Z';
const context = { repo: { owner: 'dotnet', repo: 'skills' }, runId: 123 };
const dataSha = 'a'.repeat(40);
const reportUrl = 'https://github.com/dotnet/skills/issues/17#issuecomment-123';

function dashboard(overrides = {}, count = 1) {
  return { entries: [{
    plugin: 'example',
    date: Date.parse('2026-11-05T00:00:00Z'),
    model: 'executor',
    judgeModel: 'judge',
    commit: { id: 'b'.repeat(40) },
    skills: Array.from({ length: count }, (_, index) => ({
      skill: `skill-${index}`,
      timedOut: false, targetActivationFailed: false, completionRegressed: false,
      activationContract: { evaluated: true, passed: true, count: 1, violated: 0 },
      preference: {
        count: 8, wins: 0, ties: 0, losses: 8, direction: 'worse',
        pValue: 0.00390625, alpha: 0.05, netWin: -1,
        underpowered: false, conclusive: true, minCredibleStimuli: 5, practicalPassed: true,
      },
      ...overrides,
    })),
  }] };
}

function findings(input = dashboard()) {
  return findingsFromDashboard(input, windowEnd, () => true);
}

function mock(options = {}) {
  const created = [];
  const reads = [];
  const github = { rest: {
    actions: { getWorkflowRun: async () => ({ data: { created_at: windowEnd } }) },
    repos: { listCommits: async input => {
      reads.push(input);
      return { data: [{ sha: options.sha ?? dataSha }] };
    },
    get: async input => {
      reads.push(input);
      return { data: { default_branch: options.defaultBranch ?? 'main' } };
    },
    getCommit: async input => {
      reads.push(input);
      return { data: { sha: options.defaultBranchSha ?? 'c'.repeat(40) } };
    } },
    issues: {
      listForRepo: async input => {
        reads.push(input);
        return { data: options.issuePages?.[input.page - 1] ?? options.issues ?? [] };
      },
      create: async input => {
        if (options.failAfter === created.length) throw new Error('injected API failure');
        created.push(input);
        return { data: { number: created.length } };
      },
    },
    pulls: {
      list: async () => ({ data: options.pulls ?? [] }),
      listFiles: async () => ({ data: options.files ?? [] }),
    },
  } };
  return { github, created, reads };
}

async function file(input, options = {}, args = {}) {
  const state = mock(options);
  const result = await fileFindings({
    github: state.github, context, findings: input, reportUrl, dataSha,
    weekKey: '2026-W45', ...args,
  });
  return { ...state, result };
}

test('creates a fixed actionable issue from credible official evidence', async () => {
  const { created, result } = await file(findings());
  assert.equal(result.created, 1);
  assert.equal(created[0].owner, 'dotnet');
  assert.match(created[0].title, /^\[Weekly eval\]\[High\].*example\/skill-0: regression$/);
  assert.ok(created[0].body.includes(reportUrl));
  assert.ok(created[0].body.includes(`${dataSha}/data/skill-value.json`));
  assert.match(created[0].body, /"losses": 8/);
  assert.match(created[0].body, /not proof of a skill defect/);
  assert.match(created[0].body, /Next step/);
});

test('all three documented High categories qualify; lower evidence does not', () => {
  assert.equal(findings()[0].issue, 'regression');
  assert.equal(findings(dashboard({ completionRegressed: true }))[0].issue, 'completion-regression');
  assert.equal(findings(dashboard({
    activationContract: { evaluated: true, passed: false, count: 1, violated: 1 },
  }))[0].issue, 'activation-contract-failed');
  for (const preference of [
    null,
    { ...dashboard().entries[0].skills[0].preference, underpowered: true },
    { ...dashboard().entries[0].skills[0].preference, conclusive: false },
    { ...dashboard().entries[0].skills[0].preference, pValue: 0.8, direction: 'similar' },
  ]) {
    assert.deepEqual(findings(dashboard({ preference })), []);
  }
});

test('no high findings performs no GitHub tracking reads or writes', async () => {
  const { result, reads, created } = await file([]);
  assert.deepEqual(result, { created: 0, tracked: 0, deferred: 0 });
  assert.deepEqual(reads, []);
  assert.deepEqual(created, []);
});

test('deduplicates across weeks, closed bot issues, a repeated batch, and existing tracking', async () => {
  const [finding] = findings();
  for (const options of [
    { issues: [{ user: { login: 'github-actions[bot]' }, state: 'open', body: finding.marker }] },
    { issues: [{ user: { login: 'github-actions[bot]' }, state: 'closed', body: finding.marker }] },
    { issues: [{ state: 'open', body: `Investigating ${finding.directory}` }] },
    { pulls: [{ number: 42 }], files: [{ filename: `${finding.directory}SKILL.md` }] },
    { pulls: [{ number: 42 }], files: [{ filename: `${finding.directory}eval.yaml` }] },
    { pulls: [{ number: 42 }], files: [{ filename: `tests/${finding.identity}/eval.yaml` }] },
  ]) {
    const { created, result } = await file([finding], options);
    assert.equal(created.length, 0);
    assert.equal(result.tracked, 1);
  }
  const { created, result } = await file([finding, finding]);
  assert.equal(created.length, 1);
  assert.equal(result.tracked, 1);
  assert.equal(finding.marker, findings()[0].marker);
});

test('matches tracked source and evaluation paths at directory boundaries', async () => {
  const [finding] = findings();
  for (const reference of [
    `\`${finding.directory.slice(0, -1)}\``,
    `${finding.directory}SKILL.md`,
    `\`tests/${finding.identity}\``,
    `tests/${finding.identity}/eval.yaml`,
  ]) {
    const { created, result } = await file([finding], {
      issues: [{ state: 'open', title: `Tracking ${reference}`, body: '' }],
    });
    assert.equal(created.length, 0, reference);
    assert.equal(result.tracked, 1, reference);
  }
  for (const reference of [
    `${finding.directory.slice(0, -1)}1`,
    `${finding.directory.slice(0, -1)}-extra`,
    `tests/${finding.identity}.old`,
    `otherplugins/example/skills/skill-0`,
  ]) {
    const { created } = await file([finding], {
      issues: [{ state: 'open', title: reference, body: '' }],
    });
    assert.equal(created.length, 1, reference);
  }
});

test('unrelated paths, spoofed markers, and closed manual issues do not suppress', async () => {
  const [finding] = findings();
  const { created } = await file([finding], {
    issues: [
      { user: { login: 'someone' }, state: 'closed', body: finding.marker },
      { state: 'closed', body: finding.directory },
    ],
    pulls: [{ number: 42 }],
    files: [{ filename: 'plugins/example/skills/skill-01/SKILL.md' }],
  });
  assert.equal(created.length, 1);
});

test('five-issue cap applies after deduplication and retains the rest for a rerun', async () => {
  const input = findings(dashboard({}, 8));
  const { created, result } = await file(input, {
    issues: [{ user: { login: 'github-actions[bot]' }, body: input[0].marker }],
  });
  assert.equal(created.length, 5);
  assert.deepEqual(result, { created: 5, tracked: 1, deferred: 2 });
  const retry = await file(input, {
    issues: [input[0], ...created].map(issue => ({
      user: { login: 'github-actions[bot]' }, body: issue.body ?? issue.marker,
    })),
  });
  assert.equal(retry.created.length, 2);
});

test('invalid input fails the whole batch before any issue writes', async () => {
  for (const change of [
    { identity: '../malicious' },
    { identity: 'example/@all' },
    { marker: '<!-- forged -->' },
    { directory: 'plugins/other/skills/skill/' },
    { issue: 'unproven' },
    { nextStep: '@everyone do this' },
    { evidence: { model: '``` @all https://evil.example' } },
  ]) {
    const state = mock();
    await assert.rejects(fileFindings({
      github: state.github, context, findings: [findings()[0], { ...findings()[0], ...change }],
      reportUrl, dataSha, weekKey: '2026-W45',
    }), /Invalid follow-up finding/);
    assert.deepEqual(state.created, []);
  }
  for (const input of [null, {}, { entries: 'not an array' }]) {
    assert.throws(() => findings(input), /Invalid official dashboard/);
  }
  assert.throws(() => findings(dashboard({ skill: '../escape' })), /Invalid finding identity/);
  for (const args of [
    { reportUrl: 'https://evil.example/issues/17#issuecomment-123' },
    { dataSha: '--bad' }, { weekKey: 'invalid' },
  ]) {
    await assert.rejects(file(findings(), {}, args), /Invalid follow-up publication context/);
  }
});

test('skips high findings whose current source is unavailable', () => {
  const missing = [];
  const input = findingsFromDashboard(
    dashboard(), windowEnd, () => false,
    (identity, file) => missing.push({ identity, file }),
  );
  assert.deepEqual(input, []);
  assert.deepEqual(missing, [{
    identity: 'example/skill-0',
    file: 'plugins/example/skills/skill-0/SKILL.md',
  }]);
});

test('agent findings resolve agent source and deduplicate evaluation-only fixes', async () => {
  const input = findingsFromDashboard(dashboard({ skill: 'agent.skill-0' }), windowEnd,
    source => source === 'plugins/example/agents/skill-0.agent.md');
  assert.equal(input[0].directory, 'plugins/example/agents/skill-0.agent.md');
  const { created, result } = await file(input, {
    pulls: [{ number: 42 }], files: [{ filename: 'tests/example/agent.skill-0/eval.yaml' }],
  });
  assert.deepEqual(created, []);
  assert.equal(result.tracked, 1);
});

test('incomplete deduplication and partial API failures fail closed', async () => {
  const state = mock({ issues: Array(100).fill({}) });
  await assert.rejects(fileFindings({
    github: state.github, context, findings: findings(), reportUrl, dataSha, weekKey: '2026-W45',
  }), /scan limit/);
  assert.equal(state.created.length, 0);
  for (const options of [
    { pulls: Array(51).fill({ number: 42 }) },
    { pulls: [{ number: 42 }], files: Array(100).fill({ filename: 'unrelated' }) },
  ]) {
    const limited = mock(options);
    await assert.rejects(fileFindings({
      github: limited.github, context, findings: findings(), reportUrl, dataSha, weekKey: '2026-W45',
    }), /scan limit/);
    assert.equal(limited.created.length, 0);
  }
  const failure = mock({ failAfter: 1 });
  await assert.rejects(fileFindings({
    github: failure.github, context, findings: findings(dashboard({}, 2)),
    reportUrl, dataSha, weekKey: '2026-W45',
  }), /injected API failure/);
  assert.equal(failure.created.length, 1);
});

test('deduplication reads later issue pages before deciding to create', async () => {
  const [finding] = findings();
  const { created, result, reads } = await file([finding], {
    issuePages: [
      Array(100).fill({ title: 'unrelated' }),
      [{ user: { login: 'github-actions[bot]' }, body: finding.marker }],
    ],
  });
  assert.deepEqual(created, []);
  assert.equal(result.tracked, 1);
  assert.equal(reads.length, 2);
});

test('production path uses the published report snapshot without agent fields', async () => {
  const state = mock();
  const commands = [];
  const result = await publishFollowups({
    github: state.github, context, reportUrl, dataSha, windowEnd, exists: () => true,
    runGit: (command, args) => {
      commands.push([command, args]);
      if (args[0] === 'show') return JSON.stringify(dashboard());
      if (args[0] === 'ls-tree') return `${args.at(-1)}\n`;
      return '';
    },
  });
  assert.equal(result.created, 1);
  assert.equal(result.sourceUnavailable, 0);
  assert.ok(state.reads.every(input => input.sha !== 'dashboard-eval-data'));
  assert.match(state.created[0].body, new RegExp(`blob/${dataSha}/data/skill-value\\.json`));
  assert.match(state.created[0].body, /Reporting week: 2026-W45/);
  assert.deepEqual(commands, [
    ['git', ['fetch', '--no-tags', '--depth=1', 'origin', dataSha]],
    ['git', ['show', `${dataSha}:data/skill-value.json`]],
    ['git', ['fetch', '--no-tags', '--depth=1', 'origin', 'c'.repeat(40)]],
    ['git', [
      'ls-tree', '--name-only', 'c'.repeat(40), '--',
      'plugins/example/skills/skill-0/SKILL.md',
    ]],
  ]);
  for (const [args, error] of [
    [{ dataSha: 'invalid', windowEnd }, /snapshot unavailable/],
    [{ dataSha: undefined, windowEnd }, /snapshot unavailable/],
    [{ dataSha, windowEnd: 'not-a-date' }, /window end/],
  ]) {
    await assert.rejects(publishFollowups({
      github: mock().github, context, reportUrl, ...args,
      runGit: () => assert.fail('must not fetch unverified refs'),
    }), error);
  }
});

test('production path reports unavailable sources and continues valid follow-ups', async () => {
  const state = mock();
  const commands = [];
  const result = await publishFollowups({
    github: state.github, context, reportUrl, dataSha, windowEnd,
    exists: path => path.endsWith('skill-1/SKILL.md'),
    runGit: (command, args) => {
      commands.push([command, args]);
      if (args[0] === 'show') return JSON.stringify(dashboard({}, 2));
      if (args[0] === 'ls-tree' && args.at(-1).endsWith('skill-1/SKILL.md')) {
        return `${args.at(-1)}\n`;
      }
      return '';
    },
  });
  assert.deepEqual(result, {
    created: 1, tracked: 0, deferred: 0, sourceUnavailable: 1,
  });
  assert.match(state.created[0].title, /example\/skill-1/);
  assert.deepEqual(commands.slice(2), [
    ['git', ['fetch', '--no-tags', '--depth=1', 'origin', 'c'.repeat(40)]],
    ['git', [
      'ls-tree', '--name-only', 'c'.repeat(40), '--',
      'plugins/example/skills/skill-0/SKILL.md',
    ]],
    ['git', [
      'ls-tree', '--name-only', 'c'.repeat(40), '--',
      'plugins/example/skills/skill-1/SKILL.md',
    ]],
  ]);
});

test('production path skips a source present only in the stale workflow checkout', async () => {
  const state = mock();
  const result = await publishFollowups({
    github: state.github, context, reportUrl, dataSha, windowEnd,
    exists: () => true,
    runGit: (_command, args) => args[0] === 'show' ? JSON.stringify(dashboard()) : '',
  });
  assert.deepEqual(result, {
    created: 0, tracked: 0, deferred: 0, sourceUnavailable: 1,
  });
  assert.deepEqual(state.created, []);
});

test('production path fails before writes when a source is active on the pinned default branch',
  async () => {
    const state = mock();
    await assert.rejects(publishFollowups({
      github: state.github, context, reportUrl, dataSha, windowEnd,
      exists: () => false,
      runGit: (_command, args) => {
        if (args[0] === 'show') return JSON.stringify(dashboard());
        if (args[0] === 'ls-tree') return `${args.at(-1)}\n`;
        return '';
      },
    }), /unavailable in the workflow checkout but active on the pinned default branch/);
    assert.deepEqual(state.created, []);
});
