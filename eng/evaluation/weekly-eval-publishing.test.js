const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildReport } = require('./weekly-eval-insights.js');
const { renderReport, assembleReport } = require('./weekly-eval-report.js');

const WINDOW_END = '2026-11-06T17:00:00Z';
const SNAPSHOT_SHA = 'b'.repeat(40);

const workflowPath = path.join(
  __dirname, '..', '..', '.github', 'workflows', 'weekly-eval-insights.md',
);
const workflow = fs.readFileSync(workflowPath, 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function stepScript(name) {
  const lines = workflow.split(/\r?\n/);
  const step = lines.findIndex(line => line.trim() === `- name: ${name}`);
  assert.notEqual(step, -1, `Missing step: ${name}`);
  const stepIndent = lines[step].length - lines[step].trimStart().length;
  let script = step + 1;
  while (script < lines.length && lines[script].trim() !== 'script: |') {
    const line = lines[script];
    if (line.trim() && line.length - line.trimStart().length <= stepIndent) {
      assert.fail(`Missing script for step: ${name}`);
    }
    script += 1;
  }
  assert.ok(script < lines.length, `Missing script for step: ${name}`);
  const indent = lines[script].length - lines[script].trimStart().length + 2;
  const body = [];
  for (let index = script + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() && line.length - line.trimStart().length < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n');
}

const detectionScript = stepScript('Include weekly report in threat detection');
const publisherScript = stepScript('Publish weekly evaluation report');

function reportParts(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parts = Array(8).fill('');
  let index = 0;
  let size = 0;
  for (const character of text) {
    const characterSize = Buffer.byteLength(character, 'utf8');
    if (size + characterSize > 9000) {
      index += 1;
      size = 0;
    }
    assert.ok(index < parts.length, 'Report exceeds the chunk capacity');
    parts[index] += character;
    size += characterSize;
  }
  return Object.fromEntries(parts.map((part, partIndex) => [`body_${partIndex + 1}`, part]));
}

function report(size = 23409) {
  const headings = [
    '### Weekly evaluation report - 2026-W45\n\n**Current:** Oct 30-Nov 6, 2026. **Prior:** Oct 23-30, 2026.',
    '### Executive insights',
    '### Recommendations',
    '### Trends',
    '### This week at a glance',
    '### High-level stats',
    '### Evaluation run health',
    '### Progress on matched pairs',
    '### Most and least differentiated skills versus baseline',
    '### Plugin and skill details',
    '### Resource use: tokens and time',
    '### Methodology and evidence limits',
  ].map((heading, index) => {
    let content = heading;
    if (index === 4) {
      content += '\n\n**Skills doing well**\n\n| # | Skill | Evidence |\n|---|---|---|\n' +
        '\n**Skills that need attention**\n\n' +
        '| # | Skill | Issue | Evidence | Recommended next step | Impact and tracking |\n' +
        '|---|---|---|---|---|---|\n| 1 | example | regression | 0/0/8 | Review |  |';
    }
    if (index === 9) {
      content += '\n\n<details><summary>plugin</summary>\n\n' +
        '| Skill | Category | Pair statuses | Key evidence | Conclusive | Pass T/B | Tokens T/B | Time T/B | Change vs prior week | Next step |\n' +
        '|---|---|---|---|---|---|---|---|---|---|\n\n</details>';
    }
    return index < 8 ? content : `<details><summary>Details</summary>\n\n${content}\n\n</details>`;
  }).join('\n\n');
  const prefix = `${headings}\n\nEvidence for @example.\n`;
  assert.ok(size >= Buffer.byteLength(prefix));
  return Buffer.from(prefix + 'x'.repeat(size - Buffer.byteLength(prefix)));
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-eval-publishing-'));
  const outputPath = path.join(root, 'agent_output.json');
  const detectionPath = path.join(root, 'detection.json');

  const bytes = options.bytes ?? report();
  const item = {
    type: 'publish_weekly_eval_report',
    week_key: '2026-W45',
    data_sha: SNAPSHOT_SHA,
    window_end: WINDOW_END,
    ...reportParts(bytes),
    ...options.item,
  };
  const output = { items: options.items ?? [item] };
  fs.writeFileSync(outputPath, JSON.stringify(output));
  fs.writeFileSync(detectionPath, JSON.stringify(output));

  t.after(() => {
    for (const file of [outputPath, detectionPath]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(root);
  });
  return { root, outputPath, detectionPath, bytes, item };
}

function mockGithub(options = {}) {
  const calls = { issues: [], comments: [] };
  const snapshotReads = [];
  const listForRepo = async () => {};
  const listComments = async () => {};
  const github = {
    rest: {
      actions: {
        getWorkflowRun: async () => ({
          data: { created_at: options.windowEnd ?? WINDOW_END, workflow_id: 406 },
        }),
      },
      repos: {
        listCommits: async input => {
          snapshotReads.push(input);
          return { data: [{ sha: options.snapshotSha ?? SNAPSHOT_SHA }] };
        },
      },
      issues: {
        listForRepo,
        listComments,
        create: async input => {
          calls.issues.push(input);
          return { data: { number: 17 } };
        },
        createComment: async input => {
          calls.comments.push(input);
          return { data: { html_url: 'https://github.com/dotnet/skills/issues/17#issuecomment-123' } };
        },
      },
    },
    paginate: async (method, input) => {
      if (method === listForRepo) return options.issues ?? [];
      if (method === listComments) return options.comments ?? [];
      throw new Error('Unexpected paginated request');
    },
  };
  return { github, calls, snapshotReads };
}

function mockCore() {
  return {
    failures: [],
    messages: [],
    outputs: {},
    setOutput(name, value) { this.outputs[name] = value; },
    setFailed(message) { this.failures.push(message); },
    info(message) { this.messages.push(message); },
  };
}

async function detect(f) {
  const execute = new AsyncFunction('require', 'process', detectionScript);
  await execute(require, {
    env: { DETECTION_INPUT_PATH: f.detectionPath },
  });
}

async function publish(f, options = {}) {
  const { github, calls, snapshotReads } = mockGithub(options);
  const core = mockCore();
  const execute = new AsyncFunction(
    'require', 'process', 'core', 'github', 'context', publisherScript,
  );
  await execute(
    require,
    { env: {
      GH_AW_AGENT_OUTPUT: f.outputPath,
      EXPECTED_REPOSITORY: 'dotnet/skills',
      GH_AW_ACTIONS_DIR: process.env.GH_AW_ACTIONS_DIR,
      REPORT_ISSUE_NUMBER: options.reportIssueNumber,
    } },
    core,
    github,
    { repo: { owner: 'dotnet', repo: 'skills' }, runId: 123 },
  );
  return { core, calls, snapshotReads };
}

function dashboard(number = 17) {
  return {
    number,
    user: { login: 'github-actions[bot]' },
    title: 'Weekly Evaluation Health',
    body: '<!-- weekly-eval-insights-dashboard:v1 -->',
  };
}

test('scans and publishes the same 23,409-byte report', async t => {
  const f = fixture(t);
  await detect(f);

  const scanned = JSON.parse(fs.readFileSync(f.detectionPath, 'utf8'));
  const original = JSON.parse(fs.readFileSync(f.outputPath, 'utf8'));
  assert.equal(scanned.items[0].body, f.bytes.toString('utf8'));
  assert.equal(scanned.items[0].body_1, undefined);
  assert.equal(original.items[0].body, undefined);
  assert.equal(
    Object.entries(f.item).filter(([key]) => key.startsWith('body_')).map(([, part]) => part).join(''),
    f.bytes.toString('utf8'),
  );

  const { core, calls } = await publish(f);
  assert.deepEqual(core.failures, []);
  assert.equal(calls.issues.length, 1);
  assert.equal(calls.comments.length, 1);
  assert.equal(core.outputs.report_url, 'https://github.com/dotnet/skills/issues/17#issuecomment-123');
  assert.equal(
    calls.comments[0].body,
    `${f.bytes.toString('utf8').replace('@example', '&#64;example')}` +
      `\n\n<!-- weekly-eval-evidence:v1:${'b'.repeat(40)}:2026-11-06T17:00:00Z -->` +
      '\n\n<!-- weekly-eval-insights:2026-W45 -->',
  );
});

function assembledFixture(t, evidence, editorial = {}, dataSha = SNAPSHOT_SHA) {
  const command = { items: [{ type: 'publish_weekly_eval_report', ...editorial }] };
  const template = renderReport(evidence, dataSha, 1);
  const output = assembleReport(command, template);
  return fixture(t, { items: output.items });
}

test('renders complete ranked and per-skill tables that pass the scanner and publisher', async t => {
  const winner = {
    skill: 'z-first',
    timedOut: false, targetActivationFailed: false, completionRegressed: false,
    passTotal: 8, baselineFail: 2, treatmentFail: 0,
    activationContract: { evaluated: true, passed: true, count: 8, violated: 0 },
    preference: {
      count: 8, wins: 8, ties: 0, losses: 0, direction: 'better', pValue: 0.00390625,
      alpha: 0.05, netWin: 1, conclusive: true, practicalPassed: true, underpowered: false,
    },
    baseline: { n: 8, timeMs: 1000, tokens: 100 },
    treatment: { n: 8, timeMs: 800, tokens: 80 },
  };
  const run = (plugin, date, model, skills) => ({
    plugin, date: Date.parse(date), model, judgeModel: 'judge', commit: { id: 'revision' }, skills,
  });
  const skills = [winner, { ...winner, skill: 'a-second' },
    { ...winner, skill: 'needs-attention', completionRegressed: true },
    { ...winner, skill: 'not-enough-data', preference: null }];
  const evidence = buildReport({
    dashboard: { entries: [
      run('example', '2026-11-02T00:00:00Z', 'executor-a', skills),
      run('example', '2026-11-03T00:00:00Z', 'executor-b', [winner]),
      run('example', '2026-10-27T00:00:00Z', 'executor-a', [
        { ...winner, skill: 'needs-attention' },
      ]),
      run('agentic-workflows', '2026-11-02T00:00:00Z', 'executor-a', [{ ...winner, skill: 'excluded' }]),
    ] },
    workflowRuns: [], windowEnd: WINDOW_END,
  });
  const { editorialBrief } = renderReport(evidence, SNAPSHOT_SHA, 1);
  assert.match(editorialBrief, /example\/z-first/);
  assert.match(editorialBrief, /Evaluation run health/);
  assert.match(editorialBrief, /Progress on matched pairs/);
  assert.match(editorialBrief, /1 prior published comments/);
  assert.doesNotMatch(editorialBrief, /Plugin and skill details|not-enough-data/);
  const f = assembledFixture(t, evidence, { executive_insights: 'Two skills show a benefit.' });
  await detect(f);
  const scanned = JSON.parse(fs.readFileSync(f.detectionPath, 'utf8')).items[0].body;
  assert.match(scanned, /- Two skills show a benefit\.\n\n### Recommendations/);
  assert.match(scanned, /\n\n### This week at a glance\n\n[\s\S]*?\n\n### High-level stats\n\n/);
  assert.match(scanned, /\| 1 \| example\/z-first \|[\s\S]*\| 2 \| example\/a-second \|/);
  assert.match(scanned, /\| 1 \| example\/needs-attention \| completion regression \| 1 selected latest results \| [^\n]+\|  \|/);
  for (const { skill } of skills) assert.match(scanned, new RegExp(`^\\| ${skill} \\|`, 'm'));
  assert.match(scanned, /P1: worth to completion-regression/);
  assert.match(scanned, /P1: executor-a \/ judge/);
  assert.doesNotMatch(scanned, /\| excluded \|/);
  assert.match(scanned, /paired samples T\/B: 8\/8/);
  const { core, calls } = await publish(f, { issues: [dashboard()] });
  assert.deepEqual(core.failures, []);
  assert.equal(calls.comments.length, 1);
  const marker = `\n\n<!-- weekly-eval-evidence:v1:${SNAPSHOT_SHA}:${WINDOW_END} -->\n\n` +
    '<!-- weekly-eval-insights:2026-W45 -->';
  assert.equal(calls.comments[0].body, scanned.replaceAll('&lt;', '<').replaceAll('&gt;', '>') + marker);
});

test('renders an empty window and keeps malformed editorial text out of the report', async t => {
  const evidence = buildReport({ dashboard: { entries: [] }, workflowRuns: [], windowEnd: WINDOW_END });
  const f = assembledFixture(t, evidence, {
    executive_insights: '### This week at a glance\n</details>\n- No material changes.',
    recommendations: '&#10;&#35;&#35;&#35; High-level stats\n' + 'x'.repeat(1500),
    trends: 'https://example.test\n[hidden link](https://example.test)',
  });
  await detect(f);
  const scanned = JSON.parse(fs.readFileSync(f.detectionPath, 'utf8')).items[0].body;
  assert.match(scanned, /- No material changes\.\n\n### Recommendations/);
  assert.match(scanned, /0 of 0 shown\. None this week/);
  assert.match(scanned, /### Plugin and skill details[\s\S]*?none this week/);
  assert.doesNotMatch(scanned, /example\.test|&#35;|x{80}/);
  const { core, calls } = await publish(f, { issues: [dashboard()] });
  assert.deepEqual(core.failures, []);
  assert.equal(calls.comments.length, 1);
});

test('rejects a template for a different snapshot or run window before any writes', async t => {
  for (const item of [{ data_sha: 'c'.repeat(40) }, { window_end: '2026-11-06T16:00:00Z' }]) {
    const { core, calls } = await publish(fixture(t, { item }));
    assert.match(core.failures[0], /template does not match the official evidence snapshot/);
    assert.deepEqual(calls, { issues: [], comments: [] });
  }
});

test('rejects missing and malformed report outputs', async t => {
  await t.test('missing safe output', async t => {
    const f = fixture(t, { items: [] });
    await assert.rejects(detect(f), /Expected exactly one weekly report output/);
    const { core, calls } = await publish(f);
    assert.match(core.failures[0], /only output item/);
    assert.deepEqual(calls, { issues: [], comments: [] });
  });

  await t.test('multiple safe outputs', async t => {
    const f = fixture(t, { items: [{ type: 'noop' }, { type: 'noop' }] });
    await assert.rejects(detect(f), /Expected exactly one weekly report output/);
    const { core } = await publish(f);
    assert.match(core.failures[0], /only output item/);
  });

  await t.test('missing report chunk', async t => {
    const f = fixture(t, { item: { body_1: undefined } });
    await assert.rejects(detect(f), /chunks are missing or oversized/);
    const { core, calls } = await publish(f);
    assert.match(core.failures[0], /chunks are missing or oversized/);
    assert.deepEqual(calls, { issues: [], comments: [] });
  });

  await t.test('oversized report chunk', async t => {
    const f = fixture(t, { item: { body_1: 'x'.repeat(9001) } });
    await assert.rejects(detect(f), /chunks are missing or oversized/);
    const { core } = await publish(f);
    assert.match(core.failures[0], /chunks are missing or oversized/);
  });

  await t.test('invalid UTF-8 sequence', async t => {
    const f = fixture(t, { item: { body_1: '\ud800' } });
    await assert.rejects(detect(f), /encoding or size is invalid/);
    const { core } = await publish(f);
    assert.match(core.failures[0], /encoding or size is invalid/);
  });

  await t.test('oversized UTF-8 report', async t => {
    const f = fixture(t, { bytes: Buffer.from('é'.repeat(32501)) });
    await assert.rejects(detect(f), /encoding or size is invalid/);
    const { core } = await publish(f);
    assert.match(core.failures[0], /encoding or size is invalid/);
  });
});

test('validates the week, headings, and reserved marker before publication', async t => {
  const cases = [
    { item: { week_key: '2026-W44' } },
    { item: { week_key: '2026-W99' } },
    { bytes: Buffer.from('x'.repeat(600)) },
    { bytes: Buffer.concat([report(), Buffer.from('\n<!-- weekly-eval-insights:fake -->')]) },
  ];
  for (const options of cases) {
    await t.test(JSON.stringify(options.item ?? { invalidBody: true }), async t => {
      const f = fixture(t, options);
      const { core, calls } = await publish(f);
      assert.match(core.failures[0], /input failed validation/);
      assert.deepEqual(calls, { issues: [], comments: [] });
    });
  }
});

test('sanitizes links, HTML, and control characters before posting', async t => {
  const hostile = [
    '',
    '<details><summary>Plugin</summary>kept</details>',
    'hidden<!-- weekly marker spoof -->end',
    '<img src=x onerror=alert(1)> <a href="https://evil.example">a</a>',
    '[run](https://github.com/dotnet/skills/actions/runs/1)',
    '[bad](https://evil.example/p) www.evil.example //evil.example/x',
    'https://github.com.evil.example/ https://github.com@evil.example/',
    '<!<!-- x -->-- spoof -->',
    'red\u001b[31m text\u0007 \u202eltr',
  ].join('\n');
  const bytes = Buffer.concat([report(2000), Buffer.from(hostile)]);
  const f = fixture(t, { bytes });
  await detect(f);
  const { core, calls } = await publish(f);
  assert.deepEqual(core.failures, []);
  const posted = calls.comments[0].body.replace(/\n\n<!-- weekly-eval-evidence:v1:[0-9a-f]{40}:[^ ]+ -->\n\n<!-- weekly-eval-insights:2026-W45 -->$/, '');
  assert.ok(posted.includes('<details><summary>Plugin</summary>kept</details>'));
  assert.ok(posted.includes('hiddenend'));
  assert.ok(posted.includes('&lt;img src=x onerror=alert(1)>'));
  assert.ok(posted.includes('&lt;a href="(external link removed)'));
  assert.ok(posted.includes('[run](https://github.com/dotnet/skills/actions/runs/1)'));
  assert.ok(posted.includes('[bad]((external link removed))'));
  assert.ok(posted.includes('&lt;!-- spoof -->'));
  assert.ok(posted.includes('red text ltr'));
  assert.doesNotMatch(posted, /<!--|evil\.example|<img|<a /);
});

test('rejects a comment that grows too large after mention escaping', async t => {
  const bytes = Buffer.concat([report(2000), Buffer.from(' @x'.repeat(19000))]);
  const f = fixture(t, { bytes });
  await detect(f);
  const { core, calls } = await publish(f);
  assert.match(core.failures[0], /comment size limit/);
  assert.deepEqual(calls, { issues: [], comments: [] });
});

test('preserves bold labels, tables, details, and a data-only Mermaid chart', async t => {
  const markdown = [
    '**Official evaluation workflows:** 7 scheduled runs.',
    '**Rates:** 95.52%. **Executor models:** recorded.',
    '| Metric | Current | Prior |',
    '|---|---:|---:|',
    '| Nonconclusive results | 64 | 16 |',
    '<details><summary>Plugin details</summary>',
    '',
    '**Status:** native completion regression.',
    '',
    '</details>',
    '```mermaid',
    'xychart-beta',
    '  title "Retained results"',
    '  x-axis ["Prior", "Current"]',
    '  y-axis "Results" 0 --> 1500',
    '  bar [693, 1428]',
    '```',
    '[run](https://github.com/dotnet/skills/actions/runs/1)',
  ].join('\n');
  const f = fixture(t, { bytes: Buffer.concat([report(2000), Buffer.from(markdown)]) });
  const { core, calls } = await publish(f);
  assert.deepEqual(core.failures, []);
  assert.ok(calls.comments[0].body.includes(markdown));
});

test('filters complete URL authorities containing Markdown delimiters', async t => {
  for (const destination of [
    'https://github.com(foo)user@evil.example/report',
    'https://github.com(foo(bar))user@evil.example/report',
    'https://github.com%28foo%29user%40evil.example/report',
    'https://github.com*user@evil.example/report',
    "https://github.com'user@evil.example/report",
    'https://github.com"user@evil.example/report',
    'https://github.com[user@evil.example/report',
    'https://github.com]user@evil.example/report',
    'https://github.com\u1680@evil.example/report',
    'https://github.com\u2028@evil.example/report',
    'https://github.com\u2029@evil.example/report',
    'https://github.com>@evil.example/report',
    'https://github.com<@evil.example/report',
    'https://github.com<1@evil.example/report',
    String.raw`https://github.com\*user@evil.example/report`,
    'https://github.com/dotnet/skills)[other](https://evil.example/report',
    '//github.com(foo)user@evil.example/report',
    'www.github.com(foo)user@evil.example/report',
    'https://user:password@github.com/dotnet/skills',
  ]) {
    await t.test(destination, async t => {
      const suffix = [
        `[evidence](${destination})`,
        `![image](${destination})`,
        `[external]: ${destination}`,
        destination,
      ].join('\n');
      const f = fixture(t, { bytes: Buffer.concat([report(2000), Buffer.from(suffix)]) });
      const { core, calls } = await publish(f);
      assert.deepEqual(core.failures, []);
      assert.doesNotMatch(calls.comments[0].body, /evil\.example|password/);
      assert.ok(calls.comments[0].body.includes('(external link removed)'));
    });
  }
});

test('filters encoded inline, image, and reference destinations', async t => {
  const destinations = [
    'https:&#47;&#47;evil.example/report',
    'https&#58;&#x2f;&#x2f;evil.example/report',
    'https&colon;&sol;&sol;evil.example/report',
    'https:&amp;#47;&amp;#47;evil.example/report',
    String.raw`https:\/\/evil.example/report`,
    String.raw`https:\\evil.example/report`,
    'https:/evil.example/report',
    'http:evil.example/report',
    'http&#58;evil.example/report',
    'https://github.com&#9;@evil.example/report',
  ];
  for (const destination of destinations) {
    await t.test(destination, async t => {
      const suffix = [
        `[evidence](${destination})`,
        `![image](${destination})`,
        '[reference][external]',
        `[external]: <${destination}>`,
      ].join('\n');
      const f = fixture(t, { bytes: Buffer.concat([report(2000), Buffer.from(suffix)]) });
      const { core, calls } = await publish(f);
      assert.deepEqual(core.failures, []);
      const posted = calls.comments[0].body.replace('&#64;example', '@example');
      assert.doesNotMatch(posted, /&#(?:\d+|x[\da-f]+);|&(?:colon|sol|amp);|https?:[/\\]+evil\.example/i);
      assert.ok(
        posted.includes('(external link removed)') ||
        posted.includes('[encoded character removed]'),
      );
    });
  }
});

test('filters GFM autolinks after Markdown emphasis delimiters', async t => {
  for (const prefix of ['_', '*', '~', '(']) {
    await t.test(prefix, async t => {
      const f = fixture(t, {
        bytes: Buffer.concat([report(2000), Buffer.from(`\n${prefix}www.evil.example/report`)]),
      });
      const { core, calls } = await publish(f);
      assert.deepEqual(core.failures, []);
      assert.doesNotMatch(calls.comments[0].body, /www\.evil\.example/);
      assert.ok(calls.comments[0].body.includes('(external link removed)'));
    });
  }
});

test('preserves an encoded GitHub link after normalization', async t => {
  const f = fixture(t, {
    bytes: Buffer.concat([
      report(2000),
      Buffer.from('\n[run](https:&#47;&#47;github.com/dotnet/skills/actions/runs/1)'),
    ]),
  });
  const { core, calls } = await publish(f);
  assert.deepEqual(core.failures, []);
  assert.ok(calls.comments[0].body.includes(
    '[run](https://github.com/dotnet/skills/actions/runs/1)',
  ));
});

test('enforces report byte limits and still requires the layout at the minimum size', async t => {
  for (const size of [499, 500, 2000, 65000, 65001]) {
    await t.test(`${size} bytes`, async t => {
      const f = fixture(t, { bytes: size <= 500 ? Buffer.alloc(size, 'x') : report(size) });
      if (size < 500 || size > 65000) {
        await assert.rejects(detect(f), /encoding or size is invalid/);
        const { core, calls } = await publish(f);
        assert.match(core.failures[0], /encoding or size is invalid/);
        assert.deepEqual(calls, { issues: [], comments: [] });
      } else if (size === 500) {
        await detect(f);
        const { core, calls } = await publish(f);
        assert.match(core.failures[0], /input failed validation/);
        assert.deepEqual(calls, { issues: [], comments: [] });
      } else {
        await detect(f);
        const { core, calls } = await publish(f);
        assert.deepEqual(core.failures, []);
        assert.equal(calls.comments.length, 1);
      }
    });

  }
});

test('rejects report layout drift before any publication', async t => {
  const body = report().toString();
  for (const [name, changed] of [
    ['hidden glance', body.replace('### This week at a glance', '<details>\n\n### This week at a glance')
      .replace('### High-level stats', '</details>\n\n### High-level stats')],
    ['hidden top tables', body.replace('**Skills doing well**', '<details>\n\n**Skills doing well**')
      .replace('### High-level stats', '</details>\n\n### High-level stats')],
    ['headings glued to the previous chunk', body.replace('\n\n### This week at a glance', '### This week at a glance')
      .replace('\n\n### High-level stats', '### High-level stats')],
    ['missing tracking column', body.replace(' | Impact and tracking', '')],
    ['filled tracking cell', body.replace('| Review |  |', '| Review | pending |')],
    ['run health after progress', body.replace('### Evaluation run health', '### SWAP')
      .replace('### Progress on matched pairs', '### Evaluation run health')
      .replace('### SWAP', '### Progress on matched pairs')],
    ['uncollapsed details', body.replaceAll('<details>', '').replaceAll('</details>', '')],
    ['unbalanced details', `${body}\n</details>`],
    ['same-line unbalanced details', body.replace(
      '<details><summary>Details</summary>\n\n### Methodology',
      '<details><details><summary>Details</summary>\n\n### Methodology',
    )],
    ['shared collapsed wrapper', body.replace(
      /\n\n<\/details>\n\n<details><summary>Details<\/summary>\n\n(### (?:Plugin|Resource|Methodology))/g,
      '\n\n$1',
    )],
    ['non-tabular plugin view', body.replace('| Skill | Category | Pair statuses | Key evidence |', 'Skill prose')],
    ['missing plugin evidence column', body.replace('| Conclusive |', '| Missing |')],
    ['excluded population row', body.replace('| 1 | example |', '| 1 | agentic-workflows/unskip-closed-tests |')],
    ['excluded population summary', body.replace('<summary>plugin</summary>', '<summary>agentic-workflows</summary>')],
  ]) {
    await t.test(name, async t => {
      const f = fixture(t, { bytes: Buffer.from(changed) });
      const { core, calls } = await publish(f);
      assert.match(core.failures[0], /input failed validation/);
      assert.deepEqual(calls, { issues: [], comments: [] });
    });
  }
});

test('allows scope prose that names the excluded plugin', async t => {
  const body = report().toString().replace(
    '**Prior:** Oct 23-30, 2026.',
    '**Prior:** Oct 23-30, 2026. Skill evidence excludes agentic-workflows.',
  );
  const f = fixture(t, { bytes: Buffer.from(body) });
  const { core, calls } = await publish(f, { issues: [dashboard()] });
  assert.deepEqual(core.failures, []);
  assert.equal(calls.comments.length, 1);
  assert.match(calls.comments[0].body, /excludes agentic-workflows/);
});

function legacyComment(body = 'Existing report. Windows end at 17:11:30 UTC.') {
  return {
    user: { login: 'github-actions[bot]' },
    body: `${body}\n\n<!-- weekly-eval-insights:2026-W45 -->`,
    html_url: 'https://github.com/dotnet/skills/issues/17#issuecomment-123',
    created_at: '2026-11-06T17:20:00Z',
  };
}

test('refuses to infer immutable evidence for legacy reports, even with an explicit window end', async t => {
  for (const body of [
    'Existing report',
    'Windows end at 17:11:30 UTC.',
    'Windows end at 25:11:30 UTC.',
    'Windows end at 17:11:30 UTC. Windows end at 17:15:00 UTC.',
  ]) {
    await t.test(body, async t => {
      const { github, calls, snapshotReads } = mockGithub({
        issues: [dashboard()], comments: [legacyComment(body)],
      });
      const core = mockCore();
      const f = fixture(t);
      const execute = new AsyncFunction(
        'require', 'process', 'core', 'github', 'context', publisherScript,
      );
      await assert.rejects(execute(require, { env: {
        GH_AW_AGENT_OUTPUT: f.outputPath,
        EXPECTED_REPOSITORY: 'dotnet/skills',
        GH_AW_ACTIONS_DIR: process.env.GH_AW_ACTIONS_DIR,
      } }, core, github, { repo: { owner: 'dotnet', repo: 'skills' }, runId: 123 }),
      /no recorded immutable snapshot/);
      assert.deepEqual(calls, { issues: [], comments: [] });
      assert.deepEqual(core.outputs, {});
      assert.equal(snapshotReads.length, 1);
    });
  }
});

test('records the report snapshot and reuses it on a deduplicated rerun', async t => {
  const first = await publish(fixture(t, { item: { data_sha: 'c'.repeat(40) } }), {
    issues: [dashboard()], snapshotSha: 'c'.repeat(40),
  });
  const posted = first.calls.comments[0].body;
  assert.match(posted, new RegExp(
    `\\n\\n<!-- weekly-eval-evidence:v1:${'c'.repeat(40)}:2026-11-06T17:00:00Z -->` +
    '\\n\\n<!-- weekly-eval-insights:2026-W45 -->$',
  ));
  assert.equal(first.core.outputs.data_sha, 'c'.repeat(40));
  assert.equal(first.core.outputs.window_end, '2026-11-06T17:00:00Z');

  // A later rerun in the same week sees a newer dashboard commit but must not use it.
  const rerun = await publish(fixture(t, { item: { data_sha: 'd'.repeat(40) } }), {
    issues: [dashboard()],
    snapshotSha: 'd'.repeat(40),
    comments: [{
      user: { login: 'github-actions[bot]' },
      body: posted,
      html_url: 'https://github.com/dotnet/skills/issues/17#issuecomment-123',
      created_at: '2026-11-06T17:20:00Z',
    }],
  });
  assert.deepEqual(rerun.core.failures, []);
  assert.deepEqual(rerun.calls, { issues: [], comments: [] });
  assert.equal(rerun.core.outputs.data_sha, 'c'.repeat(40));
  assert.equal(rerun.core.outputs.window_end, '2026-11-06T17:00:00Z');
});

test('follow-up step receives only trusted report outputs, not proposed issue text', async () => {
  const execute = new AsyncFunction('require', 'process', 'core', 'github', 'context',
    stepScript('File bounded high severity follow-ups'));
  const core = mockCore();
  core.warning = message => core.messages.push(message);
  let input;
  await execute(module => {
    assert.match(module, /eng\/evaluation\/weekly-eval-followups\.js$/);
    return { publishFollowups: async args => {
      input = args;
      return { created: 5, tracked: 1, deferred: 2 };
    } };
  }, { env: {
    GITHUB_WORKSPACE: '/trusted-checkout',
    REPORT_URL: 'https://github.com/dotnet/skills/issues/17#issuecomment-123',
    DATA_SHA: 'c'.repeat(40),
    WINDOW_END: '2026-11-06T17:00:00Z',
    GH_AW_AGENT_OUTPUT: 'untrusted-proposed-issues.json',
  } }, core, {}, {});
  assert.deepEqual(Object.keys(input).sort(), ['context', 'dataSha', 'github', 'reportUrl', 'windowEnd']);
  assert.equal(input.dataSha, 'c'.repeat(40));
  assert.equal(input.windowEnd, '2026-11-06T17:00:00Z');
  assert.match(core.messages.at(-1), /five-issue limit/);
});

test('rejects multiple matching dashboard issues', async t => {
  const f = fixture(t);
  const { core, calls } = await publish(f, {
    issues: [dashboard(17), dashboard(18)],
  });
  assert.match(core.failures[0], /Multiple open/);
  assert.deepEqual(calls, { issues: [], comments: [] });
});

test('a pinned dashboard receives the report without creating a replacement', async t => {
  const { core, calls } = await publish(fixture(t), {
    issues: [dashboard(1416)], reportIssueNumber: '1416',
  });
  assert.deepEqual(core.failures, []);
  assert.deepEqual(calls.issues, []);
  assert.deepEqual(calls.comments.map(comment => comment.issue_number), [1416]);
});

test('a pinned dashboard that is absent or not verified prevents all publication writes', async t => {
  const f = fixture(t);
  for (const issues of [[], [dashboard(17)], [{ ...dashboard(1416), body: '' }]]) {
    const { core, calls } = await publish(f, { issues, reportIssueNumber: '1416' });
    assert.match(core.failures[0], /not the verified open weekly evaluation dashboard/);
    assert.deepEqual(calls, { issues: [], comments: [] });
  }
});

test('declares fail-closed scan and publication checks', () => {
  assert.match(workflow, /threat-detection:\s*\n\s*continue-on-error: false/);
  assert.match(workflow, /\n  edit: false\n/);
  assert.match(workflow, /executive_insights:\s*\n\s+description:/);
  assert.doesNotMatch(workflow, /body_8:\s*\n\s+description:/);
  assert.doesNotMatch(workflow, /weekly-eval-report\.md|sha256sum|--allow-tool\s*\n\s*- "write\(/);
  assert.match(workflow, /needs: \[agent, publish_weekly_eval_report\]/);
  assert.match(workflow, /PUBLICATION_RESULT.*needs\.publish_weekly_eval_report\.result/);
  assert.match(workflow, /\[ "\$PUBLICATION_RESULT" != "success" \]/);
});

test('does not grant agent write permission in the compiled workflow', () => {
  const lock = fs.readFileSync(workflowPath.replace(/\.md$/, '.lock.yml'), 'utf8');
  const agentStart = lock.indexOf('\n  agent:\n');
  const nextJob = lock.indexOf('\n  conclusion:\n', agentStart);
  assert.ok(agentStart !== -1 && nextJob > agentStart);
  const agent = lock.slice(agentStart, nextJob);
  assert.doesNotMatch(agent, /--allow-all-paths|--allow-tool\s+[\\'"]*write(?:[\s\\'"]|$)|write\(/);
});

test('uploads fallback output only after successful secret redaction', () => {
  const lock = fs.readFileSync(workflowPath.replace(/\.md$/, '.lock.yml'), 'utf8');
  const fallbackUpload = lock.match(
    /- name: Upload agent output fallback artifact\n([\s\S]*?)(?=\n      - name: Upload agent artifacts)/,
  );
  assert.ok(fallbackUpload, 'Missing fallback artifact upload');
  assert.match(
    fallbackUpload[1],
    /if: always\(\) && steps\.redact_secrets\.outcome == 'success'/,
  );
});

test('augments the input directory consumed by the compiled detector', () => {
  const lock = fs.readFileSync(workflowPath.replace(/\.md$/, '.lock.yml'), 'utf8');
  const prepare = lock.indexOf('bash "${RUNNER_TEMP}/gh-aw/actions/prepare_threat_detection_files.sh"');
  const assemble = lock.indexOf('- name: Assemble weekly report for threat detection', prepare);
  const augment = lock.indexOf('- name: Include weekly report in threat detection', assemble);
  const invocation = lock.indexOf('threat-detect --engine', augment);
  assert.ok(prepare !== -1 && assemble > prepare && augment > assemble && invocation > augment);
  const augmentation = lock.slice(augment, invocation);
  const input = augmentation.match(/DETECTION_INPUT_PATH: ([^\r\n]+)/);
  assert.ok(input, 'Missing detector input path');
  const directory = path.posix.dirname(input[1].trim());
  const detectorCommand = lock.slice(invocation).split(/\r?\n/, 1)[0];
  assert.ok(detectorCommand.includes(`${directory}'`));
});

test('both consumers use the attempt-local template and the workflow source revision', () => {
  const lock = fs.readFileSync(workflowPath.replace(/\.md$/, '.lock.yml'), 'utf8');
  const upload = lock.indexOf('- name: Upload trusted weekly report template');
  const runAgent = lock.indexOf('id: agentic_execution');
  assert.ok(upload !== -1 && runAgent > upload, 'Template must be uploaded before the agent starts');
  assert.equal([...lock.matchAll(/name: weekly-report-template-\$\{\{ github\.run_attempt \}\}/g)].length, 3);
  for (const checkout of ['weekly report assembly', 'follow-up publisher']) {
    assert.match(lock, new RegExp(`- name: Check out trusted ${checkout}\\n(?:(?!\\n      - name:)[\\s\\S])*?ref: \\$\\{\\{ github\\.workflow_sha \\}\\}`));
  }
  const publisherAssembly = lock.slice(lock.indexOf('- name: Assemble weekly report for publication'),
    lock.indexOf('- name: Publish weekly evaluation report'));
  assert.match(publisherAssembly, /GH_AW_AGENT_OUTPUT: .*\/gh-aw\/safe-jobs\/agent_output\.json/);
});
