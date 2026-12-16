const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  buildReport,
  classify,
  classifyFailedJob,
  isDifferentiated,
  isPreferenceLoss,
  isoWeekKey,
} = require('./weekly-eval-insights.js');

function skill(overrides = {}) {
  return {
    skill: 'example',
    timedOut: false,
    targetActivationFailed: false,
    completionRegressed: false,
    passTotal: 10,
    baselineFail: 6,
    treatmentFail: 2,
    baseline: { n: 10, timeMs: 1000, tokens: 100 },
    treatment: { n: 10, timeMs: 800, tokens: 80 },
    activationContract: { evaluated: true, passed: true, count: 1, violated: 0 },
    preference: {
      count: 8,
      wins: 8,
      ties: 0,
      losses: 0,
      direction: 'better',
      pValue: 0.00390625,
      alpha: 0.05,
      netWin: 1,
      underpowered: false,
      conclusive: true,
      minCredibleStimuli: 5,
      practicalPassed: true,
    },
    ...overrides,
  };
}

function entry(
  date,
  skillValue,
  model = 'executor',
  judgeModel = 'judge',
  commit = { id: 'commit-a' },
) {
  return {
    plugin: 'plugin',
    date: Date.parse(date),
    model,
    judgeModel,
    commit,
    skills: [skillValue],
  };
}

test('differentiation requires authoritative gate evidence', () => {
  assert.equal(isDifferentiated(skill()), true);
  assert.equal(isDifferentiated(skill({
    preference: { ...skill().preference, pValue: 0.06 },
  })), false);
  assert.equal(isDifferentiated(skill({
    activationContract: { evaluated: true, passed: false, count: 1, violated: 1 },
  })), false);
  assert.equal(isDifferentiated(skill({
    activationContract: null,
  })), false);
  assert.equal(isDifferentiated(skill({
    activationContract: { evaluated: false, passed: null, count: 0, violated: 0 },
  })), false);
  assert.equal(isDifferentiated(skill({
    targetActivationFailed: true,
  })), false);
  assert.equal(isDifferentiated(skill({
    targetActivationFailed: undefined,
  })), false);
  assert.equal(isDifferentiated(skill({
    completionRegressed: undefined,
  })), false);
  assert.equal(classify(skill({
    targetActivationFailed: true,
  })), 'activation-failed');
  assert.equal(classify(skill({
    completionRegressed: undefined,
  })), 'native-outcome-unverified');
});

test('nonconclusive measurements take priority over unverified activation', () => {
  const invalidWithUnevaluatedContract = skill({
    activationContract: { evaluated: false, passed: null, count: 0, violated: 0 },
    preference: {
      ...skill().preference,
      conclusive: false,
    },
  });
  const invalidWithoutContract = skill({
    activationContract: undefined,
    preference: null,
  });

  assert.equal(classify(invalidWithUnevaluatedContract), 'nonconclusive');
  assert.equal(classify(invalidWithoutContract), 'nonconclusive');
  assert.equal(classify({
    ...invalidWithUnevaluatedContract,
    completionRegressed: true,
  }), 'completion-regression');
  assert.equal(classify({
    ...invalidWithoutContract,
    targetActivationFailed: true,
  }), 'activation-failed');
});

test('credible reverse preference is reported as a preference loss', () => {
  const loss = skill({
    preference: {
      ...skill().preference,
      wins: 0,
      losses: 8,
      direction: 'worse',
      netWin: -1,
    },
  });

  assert.equal(isPreferenceLoss(loss), true);
  assert.equal(classify(loss), 'preference-loss');
  assert.equal(isDifferentiated(loss), false);
  assert.equal(isPreferenceLoss({
    ...loss,
    activationContract: null,
  }), false);
  assert.equal(isPreferenceLoss({
    ...loss,
    activationContract: { evaluated: false, passed: null, count: 0, violated: 0 },
  }), false);
});

test('native completion regression overrides favorable preference evidence', () => {
  const regression = skill({
    completionRegressed: true,
  });

  assert.equal(isDifferentiated(regression), false);
  assert.equal(isPreferenceLoss(regression), false);
  assert.equal(classify(regression), 'completion-regression');

  const report = buildReport({
    dashboard: {
      entries: [
        {
          ...entry('2026-10-17T00:00:00Z', regression),
          executionId: 'run-1',
        },
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  assert.equal(report.current.differentiatedResults, 0);
  assert.equal(report.current.preferenceLossResults, 0);
  assert.equal(report.current.completionRegressionResults, 1);
  assert.equal(report.current.signals.completionRegressions.length, 1);
});

test('pair status flags the latest native completion regression and never counts it as favorable', () => {
  const regressed = skill({ completionRegressed: true });
  const report = buildReport({
    dashboard: { entries: [
      entry('2026-10-15T00:00:00Z', skill({ skill: 'recovered', completionRegressed: true })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'recovered' })),
      entry('2026-10-17T00:00:00Z', regressed),
    ] },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });
  const status = Object.fromEntries(report.current.byModelPair.map(row => [row.skill, row.assessment.status]));
  assert.deepEqual(status, { example: 'completion-regression', recovered: 'worth' });
  assert.deepEqual(report.current.signals.mostDifferentiated.map(row => row.skill), ['recovered']);
  assert.deepEqual(report.current.signals.leastDifferentiated.map(row => row.skill), ['example']);
  assert.equal(report.current.valueSummary.favorablePairs, 1);
  assert.equal(report.current.valueSummary.decidedPairs, 2);
});

test('missing native outcomes cannot imply favorable status or recovery from a regression', () => {
  for (const nativeField of ['completionRegressed', 'targetActivationFailed']) {
    for (const missing of [undefined, null, 'false']) {
      const report = buildReport({
        dashboard: { entries: [
          entry('2026-10-10T00:00:00Z', skill({ completionRegressed: true })),
          entry('2026-10-15T00:00:00Z', skill()),
          entry('2026-10-17T00:00:00Z', skill({ [nativeField]: missing })),
        ] },
        workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
      });
      const pair = report.current.byModelPair[0];
      assert.equal(pair.assessment.status, 'insufficient');
      assert.equal(pair.insufficientReason, 'native-outcome-unverified');
      assert.equal(report.current.valueSummary.favorablePairs, 0);
      assert.equal(report.current.valueSummary.decidedPairs, 0);
      assert.deepEqual(report.current.skillFocus.doingWell, []);
      assert.match(report.current.skillFocus.skills[0].nextStep, /native completion/);
      assert.equal(report.current.measurementHealth.insufficientPairsByReason['native-outcome-unverified'], 1);
      assert.equal(report.infrastructureIssues.items.find(item =>
        item.category === 'insufficient:native-outcome-unverified').count, 1);
      assert.equal(report.comparison.statusTransitions.categories['gained-benefit'], 0);
      assert.equal(report.comparison.statusTransitions.categories['resolved-regression'], 0);
    }
  }
});

test('known native failures take priority over other missing native outcome fields', () => {
  const report = buildReport({
    dashboard: { entries: [
      entry('2026-10-17T00:00:00Z', skill({
        skill: 'completion', completionRegressed: true, targetActivationFailed: undefined,
      })),
      entry('2026-10-17T00:00:00Z', skill({
        skill: 'activation', completionRegressed: undefined, targetActivationFailed: true,
      })),
    ] },
    workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  assert.deepEqual(Object.fromEntries(report.current.byModelPair.map(pair =>
    [pair.skill, pair.assessment.status])), {
    completion: 'completion-regression',
    activation: 'activation-contract-failed',
  });
});

test('weekly report separates reliability, differentiation, and pass rate', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        entry('2026-10-17T00:00:00Z', skill()),
        entry('2026-10-18T00:00:00Z', skill({
          preference: { ...skill().preference, conclusive: false },
          treatmentFail: 5,
        })),
        entry('2026-10-10T00:00:00Z', skill()),
      ],
    },
    workflowRuns: [
      {
        id: 1,
        created_at: '2026-10-17T00:00:00Z',
        run_started_at: '2026-10-17T00:01:00Z',
        updated_at: '2026-10-17T00:11:00Z',
        conclusion: 'success',
        html_url: 'https://github.com/dotnet/skills/actions/runs/1',
      },
      {
        id: 2,
        created_at: '2026-10-18T00:00:00Z',
        run_started_at: '2026-10-18T00:02:00Z',
        updated_at: '2026-10-18T00:12:00Z',
        conclusion: 'failure',
        html_url: 'https://github.com/dotnet/skills/actions/runs/2',
      },
    ],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  assert.equal(report.weekKey, '2026-W43');
  assert.equal(report.workflowRuns.count, 2);
  assert.equal(report.workflowRuns.averageDurationMs, 600000);
  assert.equal(report.current.publishedResults, 2);
  assert.equal(report.current.publishedConclusiveResults, 1);
  assert.equal(report.current.publishedResultReliabilityRate, 0.5);
  assert.equal(report.current.differentiatedResults, 1);
  assert.equal(report.current.differentiationRate, 1);
  assert.equal(report.current.plugins[0].skills[0].treatmentPassRate, 0.65);
  assert.equal(report.current.plugins[0].skills[0].flaky, true);
  assert.equal(report.current.plugins[0].skills[0].modelSensitive, false);
  assert.equal(report.current.plugins[0].skills[0].consistentlyPassing, false);
  assert.equal(report.previous.differentiatedResults, 1);
  assert.equal(report.aiCredits.available, false);
});

test('resource metrics are not double counted across judges', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        {
          ...entry('2026-10-17T00:00:00Z', skill(), 'executor', 'judge-a'),
          commit: { id: 'same-run' },
          executionId: 'run-1',
        },
        {
          ...entry('2026-10-17T00:00:01Z', skill(), 'executor', 'judge-b'),
          commit: { id: 'same-run' },
          executionId: 'run-1',
        },
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills[0];
  assert.equal(result.publishedResults, 2);
  assert.equal(result.metricObservationCount, 1);
  assert.equal(result.pairedScenarioCount, 10);
  assert.equal(result.averageTreatmentTokens, 80);
  assert.equal(result.flaky, false);
  assert.equal(result.modelSensitive, false);
});

test('resource deduplication keeps the richest judge view', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        {
          ...entry('2026-10-17T00:00:00Z', skill({
            baseline: { n: 0, timeMs: null, tokens: null },
            treatment: { n: 0, timeMs: null, tokens: null },
          }), 'executor', 'judge-a'),
          executionId: 'run-1',
        },
        {
          ...entry('2026-10-17T00:00:01Z', skill(), 'executor', 'judge-b'),
          executionId: 'run-1',
        },
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills[0];
  assert.equal(result.metricObservationCount, 1);
  assert.equal(result.pairedScenarioCount, 10);
  assert.equal(result.averageTreatmentTokens, 80);
});

test('pass telemetry includes every retained judge view', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        {
          ...entry('2026-10-17T00:00:00Z', skill({
            treatmentFail: 0,
          }), 'executor', 'judge-a'),
          executionId: 'run-1',
        },
        {
          ...entry('2026-10-17T00:00:01Z', skill({
            treatmentFail: 10,
          }), 'executor', 'judge-b'),
          executionId: 'run-1',
        },
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills[0];
  assert.equal(result.metricObservationCount, 1);
  assert.equal(result.treatmentPassRate, 0.5);
  assert.equal(result.consistentlyPassing, false);
});

test('resource metrics preserve independent runs on the same day', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        {
          ...entry('2026-10-17T00:00:00Z', skill(), 'executor', 'judge'),
          commit: { id: 'commit-a' },
          executionId: 'run-a',
        },
        {
          ...entry('2026-10-17T12:00:00Z', skill({
            treatmentFail: 10,
          }), 'executor', 'judge'),
          commit: { id: 'commit-a' },
          executionId: 'run-b',
        },
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills[0];
  assert.equal(result.metricObservationCount, 2);
  assert.equal(result.treatmentPassRate, 0.4);
  assert.equal(result.consistentlyPassing, false);
});

test('plugin variability signals are derived within each skill', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        {
          plugin: 'plugin',
          date: Date.parse('2026-10-17T00:00:00Z'),
          executionId: 'run-1',
          model: 'executor',
          judgeModel: 'judge',
          skills: [
            skill({ skill: 'improves' }),
            skill({
              skill: 'unchanged',
              preference: {
                ...skill().preference,
                direction: 'tie',
                pValue: 1,
                practicalPassed: false,
              },
            }),
          ],
        },
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const plugin = report.current.plugins[0];
  assert.equal(plugin.flaky, false);
  assert.equal(plugin.modelSensitive, false);
});

test('consistent passing requires pass evidence for every metric observation', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        {
          ...entry('2026-10-17T00:00:00Z', skill({
            treatmentFail: 0,
          })),
          executionId: 'run-a',
        },
        {
          ...entry('2026-10-18T00:00:00Z', skill({
            passTotal: 0,
            treatmentFail: 0,
            baselineFail: 0,
          })),
          executionId: 'run-b',
        },
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  assert.equal(report.current.plugins[0].skills[0].consistentlyPassing, false);
});

test('stable outcome differences across models are model sensitivity, not flakiness', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        entry('2026-10-17T00:00:00Z', skill(), 'executor-a', 'judge'),
        entry('2026-10-17T00:00:01Z', skill({
          preference: { ...skill().preference, direction: 'tie', pValue: 1, practicalPassed: false },
        }), 'executor-b', 'judge'),
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills[0];
  assert.equal(result.flaky, false);
  assert.equal(result.modelSensitive, true);
});

test('outcome changes across revisions are trends, not flakiness', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        entry(
          '2026-10-17T00:00:00Z',
          skill(),
          'executor',
          'judge',
          { id: 'commit-a' },
        ),
        entry(
          '2026-10-18T00:00:00Z',
          skill({
            preference: {
              ...skill().preference,
              direction: 'tie',
              pValue: 1,
              practicalPassed: false,
            },
          }),
          'executor',
          'judge',
          { id: 'commit-b' },
        ),
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills[0];
  assert.equal(result.flaky, false);
  assert.equal(result.modelSensitive, false);
  assert.equal(result.variabilityComparability, 'known');
  assert.deepEqual(result.revisionStatuses, [
    { revision: 'commit-a', statuses: ['differentiated'] },
    { revision: 'commit-b', statuses: ['no-change'] },
  ]);
});

test('model differences across revisions are not model sensitivity', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        entry(
          '2026-10-17T00:00:00Z',
          skill(),
          'executor-a',
          'judge',
          { id: 'commit-a' },
        ),
        entry(
          '2026-10-18T00:00:00Z',
          skill({
            preference: {
              ...skill().preference,
              direction: 'tie',
              pValue: 1,
              practicalPassed: false,
            },
          }),
          'executor-b',
          'judge',
          { id: 'commit-b' },
        ),
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills[0];
  assert.equal(result.flaky, false);
  assert.equal(result.modelSensitive, false);
  assert.equal(result.variabilityComparability, 'known');
});

test('missing revision evidence leaves variability comparability unknown', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        entry('2026-10-17T00:00:00Z', skill(), 'executor', 'judge', null),
        entry('2026-10-18T00:00:00Z', skill({
          preference: {
            ...skill().preference,
            direction: 'tie',
            pValue: 1,
            practicalPassed: false,
          },
        }), 'executor', 'judge', null),
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills[0];
  assert.equal(result.flaky, false);
  assert.equal(result.modelSensitive, false);
  assert.equal(result.variabilityComparability, 'unknown');
  assert.deepEqual(result.revisionStatuses, []);
});

test('week keys use the ISO week year', () => {
  assert.equal(isoWeekKey(new Date('2025-12-30T00:00:00Z')), '2026-W01');
});

test('weekly evidence reads retry transient errors without emitting failed pages', () => {
  const { spawnSync } = require('node:child_process');
  const helper = fs.readFileSync(path.join(__dirname, 'weekly-eval-api.sh'), 'utf8')
    .replace(/\r\n/g, '\n');
  const run = (scenario) => spawnSync('bash', ['-s', '--', scenario], {
    encoding: 'utf8',
    timeout: 30000,
    input: `${helper}
set -euo pipefail
scenario="$1"
retried=0
gh() {
  test "$*" = "api --method GET --paginate repos/example/project" || return 9
  printf 'request\\n' >&2
  if [ "$scenario" = forbidden ]; then
    printf 'gh: Forbidden (HTTP 403)\\n' >&2
    return 1
  fi
  if [ "$scenario" = persistent ] || [ "$retried" -eq 0 ]; then
    printf 'partial page\\n'
    printf 'stream error: stream ID 1; CANCEL; received from peer\\n' >&2
    return 1
  fi
  printf 'complete pages\\n'
}
sleep() {
  printf 'backoff %s\\n' "$1" >&2
  retried=1
}
weekly_eval_api_get --paginate repos/example/project
`,
  });

  for (const [scenario, status, requests, backoffs, output] of [
    ['recover', 0, 2, ['backoff 2'], 'complete pages\n'],
    ['persistent', 1, 3, ['backoff 2', 'backoff 4'], ''],
    ['forbidden', 1, 1, [], ''],
  ]) {
    const result = run(scenario);
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout.replace(/\r\n/g, '\n'), output);
    const lines = result.stderr.split(/\r?\n/);
    assert.equal(lines.filter(line => line === 'request').length, requests);
    assert.deepEqual(lines.filter(line => line.startsWith('backoff ')), backoffs);
  }
});

test('collection and publication use the same attempt-stable workflow timestamp', () => {
  const workflow = fs.readFileSync(
    path.join(__dirname, '..', '..', '.github', 'workflows', 'weekly-eval-insights.md'),
    'utf8',
  );

  assert.match(
    workflow,
    /weekly_eval_api_get "repos\/\$\{REPOSITORY\}\/actions\/runs\/\$\{GITHUB_RUN_ID\}"[\s\S]*--jq \.created_at/,
  );
  assert.match(workflow, /new Date\(currentRun\.data\.created_at\)/);
  assert.doesNotMatch(workflow, /currentRun\.data\.run_started_at|--jq \.run_started_at/);
  assert.doesNotMatch(workflow, /window_end="\$\(date -u/);
  assert.equal(isoWeekKey(new Date('2026-10-25T23:58:00Z')), '2026-W43');
  assert.equal(isoWeekKey(new Date('2026-10-26T00:00:00Z')), '2026-W44');
  assert.equal(isoWeekKey(new Date('2026-10-26T00:01:00Z')), '2026-W44');

  const report = buildReport({
    dashboard: { entries: [] },
    workflowRuns: [],
    windowEnd: '2026-10-26T00:00:00Z',
  });
  assert.equal(report.weekKey, '2026-W44');

  const retainedReport = buildReport({
    dashboard: { entries: [] },
    workflowRuns: [],
    windowEnd: '2026-10-23T17:00:00Z',
  });
  assert.equal(retainedReport.weekKey, '2026-W43');
  assert.equal(isoWeekKey(new Date('2026-10-23T17:00:00Z')), retainedReport.weekKey);
  assert.notEqual(isoWeekKey(new Date('2026-10-26T00:01:00Z')), retainedReport.weekKey);
});

test('unfinished workflow runs do not affect duration averages', () => {
  const report = buildReport({
    dashboard: { entries: [] },
    workflowRuns: [
      {
        id: 1,
        created_at: '2026-10-17T00:00:00Z',
        run_started_at: '2026-10-17T00:01:00Z',
        updated_at: '2026-10-17T00:11:00Z',
        conclusion: 'success',
      },
      {
        id: 2,
        created_at: '2026-10-18T00:00:00Z',
        run_started_at: '2026-10-18T00:01:00Z',
        updated_at: '2026-10-18T00:02:00Z',
        conclusion: null,
        status: 'in_progress',
      },
    ],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  assert.equal(report.workflowRuns.count, 2);
  assert.equal(report.workflowRuns.conclusions.in_progress, 1);
  assert.equal(report.workflowRuns.averageDurationMs, 600000);
});

test('failure classification checks the judge probe before rate limits', () => {
  assert.equal(
    classifyFailedJob(['Copilot PAT pool entry 4 failed its availability probe with an unexpected non-rate-limit error']),
    'judge-availability-probe',
  );
  assert.equal(
    classifyFailedJob(['Copilot PAT pool entry 4 failed its gpt-5.6-terra availability probe with an unexpected non-rate-limit error']),
    'replaced-model-availability-probe',
  );
  assert.equal(
    classifyFailedJob(['Copilot PAT pool entry 4 failed its claude-opus-5.5 availability probe with an unexpected non-rate-limit error']),
    'judge-availability-probe',
  );
  assert.equal(
    classifyFailedJob(['No healthy Copilot PAT pool entry was found; configured entries were rate-limited or timed out']),
    'copilot-pool-exhausted',
  );
  assert.equal(classifyFailedJob(['Request was rate limited (429)']), 'rate-limit');
  assert.equal(classifyFailedJob(['Process completed with exit code 1.']), 'unclassified');
  assert.equal(classifyFailedJob([]), 'unclassified');
});

test('run health groups failed jobs by cause and run', () => {
  const report = buildReport({
    dashboard: { entries: [] },
    workflowRuns: [
      { id: 1, created_at: '2026-10-17T00:00:00Z', conclusion: 'failure', html_url: 'https://github.com/dotnet/skills/actions/runs/1' },
      { id: 2, created_at: '2026-10-18T00:00:00Z', conclusion: 'failure', html_url: 'https://github.com/dotnet/skills/actions/runs/2' },
    ],
    failedJobs: [
      { runId: 1, messages: ['Dashboard deployment completed, but the replay source could not be resolved'] },
      { runId: 2, messages: ['Could not resolve AGENTVIZ branch main'] },
      { runId: 2, messages: ['Vally comparison watchdog expired after 60 minutes.'] },
      { runId: 99, messages: ['Vally comparison watchdog expired after 60 minutes.'] },
    ],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  assert.equal(report.workflowRuns.failedJobsAvailable, true);
  assert.deepEqual(
    report.workflowRuns.failureCauses.map(cause => [cause.category, cause.jobCount, cause.runCount]),
    [['replay-viewer-unavailable', 2, 2], ['comparison-watchdog', 1, 1]],
  );
  assert.deepEqual(report.workflowRuns.references[0].failedJobCauses, {
    'replay-viewer-unavailable': 1,
    'comparison-watchdog': 1,
  });
});

test('differentiation is split by judge and pass-rate lift is reported', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        entry('2026-10-17T00:00:00Z', skill(), 'executor', 'strict-judge'),
        entry('2026-10-17T00:00:00Z', skill({ preference: { ...skill().preference, direction: 'none' } }), 'executor', 'strict-judge'),
        entry('2026-10-17T00:00:00Z', skill(), 'executor', 'lenient-judge'),
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  assert.deepEqual(
    report.current.byJudge.map(judge => [judge.judgeModel, judge.differentiationRate]),
    [['lenient-judge', 1], ['strict-judge', 0.5]],
  );
  assert.equal(report.current.passRateLift, 0.4);
});

test('skill rankings use latest dashboard status per pair, not pooled pass rates or run counts', () => {
  const neutral = { ...skill().preference, direction: 'none' };
  const report = buildReport({
    dashboard: {
      entries: [
        entry('2026-10-16T00:00:00Z', skill({ skill: 'strong', preference: neutral })),
        entry('2026-10-17T00:00:00Z', skill({ skill: 'strong' })),
        entry('2026-10-17T00:00:00Z', skill({ skill: 'flat', preference: neutral, treatmentFail: 9 })),
        entry('2026-10-17T00:00:00Z', skill({
          skill: 'worse',
          preference: { ...skill().preference, direction: 'worse', netWin: -1 },
        })),
        entry('2026-10-17T00:00:00Z', skill({
          skill: 'sparse', preference: { ...skill().preference, underpowered: true },
        })),
        entry('2026-10-17T00:00:00Z', skill({
          skill: 'activation', activationContract: { evaluated: true, passed: false },
        })),
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });
  const names = list => list.map(item => item.skill);

  assert.deepEqual(names(report.current.signals.mostDifferentiated), ['strong']);
  assert.deepEqual(names(report.current.signals.leastDifferentiated).slice(0, 2), ['worse', 'flat']);
  assert.deepEqual(names(report.current.signals.treatmentBelowBaseline), ['worse']);
  assert.deepEqual(names(report.current.signals.insufficientEvidence), ['sparse']);
  assert.deepEqual(names(report.current.signals.activationContractFailures), ['activation']);
});

test('weekly assessments, model grouping, and resource values match the dashboard directly', () => {
  const dashboard = require('../dashboard/skill-value.js');
  const entries = [
    entry('2026-10-16T00:00:00Z', skill({ treatment: { n: 10, timeMs: 2000, tokens: 500 } })),
    entry('2026-10-17T00:00:00Z', skill({
      treatment: { n: 10, timeMs: 800, tokens: 80, cacheRead: 1000000, cacheWrite: 500000 },
    })),
    entry('2026-10-17T00:00:00Z', skill({
      treatment: { n: 10, timeMs: 1800, tokens: 180 },
    }), 'other-executor'),
    entry('2026-10-17T00:00:00Z', skill({
      baseline: { n: 4, timeMs: 1000, tokens: 100 },
    }), 'executor', 'other-judge'),
    entry('2026-10-17T00:00:00Z', skill({
      activationContract: null,
    }), 'missing-activation'),
    entry('2026-10-17T00:00:00Z', skill({
      preference: { ...skill().preference, practicalPassed: false },
    }), 'no-practical-effect'),
  ];
  const report = buildReport({
    dashboard: { entries }, workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  const expected = dashboard.aggregate(entries);
  assert.equal(report.current.byModelPair.length, expected.length);
  for (const [index, row] of report.current.byModelPair.entries()) {
    const source = expected[index];
    assert.deepEqual(row.assessment, dashboard.valueAssessment(source));
    assert.deepEqual(row.baseline, source.baseline);
    assert.deepEqual(row.treatment, source.treatment);
    assert.deepEqual([row.plugin, row.skill, row.model, row.judge],
      [source.plugin, source.skill, source.model, source.judge]);
  }
  const original = report.current.byModelPair.find(row => row.model === 'executor' && row.judge === 'judge');
  assert.equal(original.assessment.status, 'worth');
  assert.equal(original.treatment.tokens, 80);
  assert.ok(Math.abs(original.tokenOverheadRatio + 0.2) < 1e-10);
  assert.equal(original.date, Date.parse('2026-10-17T00:00:00Z'));
  assert.equal(original.history, undefined);
  assert.deepEqual(new Set(report.current.byModelPair.map(row => row.assessment.status)),
    new Set(['worth', 'tradeoff', 'preference-only', 'insufficient', 'unproven']));
});

test('insufficient pairs get one reason in dashboard branch order, and value is split from measurement health', () => {
  const preference = skill().preference;
  const report = buildReport({
    dashboard: { entries: [
      entry('2026-10-17T00:00:00Z', skill({ skill: 'good' })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'flat', preference: { ...preference, direction: 'none' } })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'no-activation', activationContract: null, preference: null })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'no-preference', preference: null })),
      entry('2026-10-17T00:00:00Z', skill({
        skill: 'incomplete', preference: { ...preference, conclusive: false, underpowered: true },
      })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'sparse', preference: { ...preference, underpowered: true } })),
    ] },
    workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  const reasons = Object.fromEntries(report.current.byModelPair.map(row => [row.skill, row.insufficientReason]));
  assert.deepEqual(reasons, {
    good: null,
    flat: null,
    'no-activation': 'activation-unverified',
    'no-preference': 'no-preference-evidence',
    incomplete: 'measurement-incomplete',
    sparse: 'too-few-trials',
  });
  assert.equal(report.current.valueSummary.decidedPairs, 2);
  assert.equal(report.current.valueSummary.favorableRateOfDecided, 0.5);
  assert.equal(report.current.measurementHealth.retainedResults, 6);
  assert.equal(report.current.measurementHealth.conclusiveResults, 3);
  assert.equal(report.current.measurementHealth.nonconclusiveResults, 3);
  assert.equal(report.current.measurementHealth.underpoweredConclusiveResults, 1);
  assert.equal(report.current.publishedNonconclusiveResults, 3);
});

test('skill focus lists well-performing skills and the highest-severity issue with a next step', () => {
  const preference = skill().preference;
  const worse = { ...preference, direction: 'worse', netWin: -1 };
  const entries = [
    entry('2026-10-17T00:00:00Z', skill({ skill: 'mixed' })),
    entry('2026-10-17T00:00:00Z', skill({ skill: 'mixed', preference: worse }), 'other-executor'),
    entry('2026-10-17T00:00:00Z', skill({ skill: 'native', completionRegressed: true })),
    entry('2026-10-17T00:00:00Z', skill({ skill: 'flat', preference: { ...preference, direction: 'none' } })),
    entry('2026-10-17T00:00:00Z', skill({ skill: 'partly', preference: { ...preference, direction: 'none' } })),
    entry('2026-10-17T00:00:00Z', skill({ skill: 'partly' }), 'other-executor'),
    entry('2026-10-17T00:00:00Z', skill({ skill: 'sparse', preference: { ...preference, underpowered: true } })),
  ];
  for (let index = 0; index < 12; index += 1) {
    entries.push(entry('2026-10-17T00:00:00Z', skill({ skill: `good-${String(index).padStart(2, '0')}` })));
  }
  const report = buildReport({
    dashboard: { entries }, workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  const focus = report.current.skillFocus;

  assert.deepEqual(focus.needsAttention.map(item => [item.skill, item.issue, item.insufficientReason]), [
    ['native', 'completion-regression', null],
    ['mixed', 'regression', null],
  ]);
  assert.match(focus.needsAttention[1].nextStep, /losing scenarios/);
  assert.equal(focus.needsAttentionTotal, 2);
  assert.equal(focus.unprovenTotal, 1);
  assert.equal(focus.insufficientTotal, 1);
  assert.equal(focus.skills.length, 17);
  assert.equal(focus.skillCount, 17);
  assert.match(focus.skills.find(item => item.skill === 'flat').nextStep, /Do not retire/);
  assert.equal(focus.skills.find(item => item.skill === 'sparse').insufficientReason, 'too-few-trials');
  assert.equal(focus.needsAttention[1].examplePair.model, 'other-executor');
  assert.equal(focus.doingWellTotal, 13);
  assert.equal(focus.doingWell.length, 10);
  assert.deepEqual(focus.doingWell.map(item => item.skill),
    Array.from({ length: 10 }, (_, index) => `good-${String(index).padStart(2, '0')}`));
  assert.equal(focus.doingWell[0].bestPair.status, 'worth');
});

test('skill focus uses latest pair results and does not flag recovered completion regressions', () => {
  const report = buildReport({
    dashboard: { entries: [
      entry('2026-10-17T00:00:00Z', skill({ skill: 'recovered', completionRegressed: true })),
      entry('2026-10-18T00:00:00Z', skill({ skill: 'recovered' })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'mixed', completionRegressed: true })),
      entry('2026-10-18T00:00:00Z', skill({ skill: 'mixed' })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'mixed', completionRegressed: true }), 'other'),
      entry('2026-10-18T00:00:00Z', skill({ skill: 'mixed', completionRegressed: true }), 'other'),
    ] },
    workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  const focus = report.current.skillFocus;
  assert.equal(report.current.completionRegressionResults, 4);
  assert.deepEqual(focus.doingWell.map(item => item.skill), ['recovered']);
  assert.equal(focus.doingWell[0].completionRegressionResults, 0);
  assert.equal(focus.needsAttentionTotal, 1);
  const mixed = focus.needsAttention[0];
  assert.equal(mixed.skill, 'mixed');
  assert.equal(mixed.completionRegressionResults, 1);
  assert.equal(mixed.affectedPairs, 1);
  assert.equal(mixed.pairCount, 2);
  assert.equal(mixed.examplePair.model, 'other');
  assert.equal(mixed.examplePair.status, 'completion-regression');
});

test('skill focus agrees with pair selection when latest result dates tie', () => {
  const report = buildReport({
    dashboard: { entries: [
      entry('2026-10-18T00:00:00Z', skill({ skill: 'healthy-first' })),
      entry('2026-10-18T00:00:00Z', skill({ skill: 'healthy-first', completionRegressed: true })),
      entry('2026-10-18T00:00:00Z', skill({ skill: 'regressed-first', completionRegressed: true })),
      entry('2026-10-18T00:00:00Z', skill({ skill: 'regressed-first' })),
    ] },
    workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  assert.deepEqual(report.current.skillFocus.doingWell.map(item => item.skill), ['healthy-first']);
  assert.deepEqual(report.current.skillFocus.needsAttention.map(item => item.skill), ['regressed-first']);
});

test('excludes workflow packages from all skill evidence but keeps shared run health', () => {
  const excluded = entry('2026-10-17T00:00:00Z', skill({ completionRegressed: true }));
  excluded.plugin = 'agentic-workflows';
  const priorExcluded = { ...excluded, date: Date.parse('2026-10-10T00:00:00Z') };
  const report = buildReport({
    dashboard: { entries: [excluded, priorExcluded, entry('2026-10-17T00:00:00Z', skill())] },
    workflowRuns: [{ id: 1, created_at: '2026-10-17T00:00:00Z', conclusion: 'failure' }],
    windowEnd: '2026-10-21T17:00:00Z',
  });
  assert.equal(report.current.publishedResults, 1);
  assert.equal(report.current.skillFocus.skillCount, 1);
  assert.equal(report.current.valueSummary.pairCount, 1);
  assert.equal(report.current.measurementHealth.retainedResults, 1);
  assert.equal(report.previous.publishedResults, 0);
  for (const section of [report.current, report.previous, report.comparison]) {
    assert.doesNotMatch(JSON.stringify(section), /agentic-workflows/);
  }
  assert.equal(report.workflowRuns.count, 1);
  assert.equal(report.workflowRuns.conclusions.failure, 1);
});

test('status transitions categorize matched pairs and flag revision changes', () => {
  const preference = skill().preference;
  const neutral = { ...preference, direction: 'none' };
  const worse = { ...preference, direction: 'worse', netWin: -1 };
  const report = buildReport({
    dashboard: { entries: [
      entry('2026-10-10T00:00:00Z', skill({ skill: 'gained', preference: neutral })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'gained' }), 'executor', 'judge', { id: 'commit-b' }),
      entry('2026-10-10T00:00:00Z', skill({ skill: 'lost' })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'lost', preference: neutral })),
      entry('2026-10-10T00:00:00Z', skill({ skill: 'broke' })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'broke', preference: worse })),
      entry('2026-10-10T00:00:00Z', skill({ skill: 'stable' })),
      entry('2026-10-17T00:00:00Z', skill({ skill: 'stable' })),
    ] },
    workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  const transitions = report.comparison.statusTransitions;
  assert.equal(transitions.matchedPairs, 4);
  assert.equal(transitions.categories['new-regression'], 1);
  assert.equal(transitions.categories['lost-benefit'], 1);
  assert.equal(transitions.categories['gained-benefit'], 1);
  assert.equal(transitions.categories.unchanged, 1);
  assert.deepEqual(transitions.changes.map(change => [change.skill, change.category, change.revisionChanged]), [
    ['broke', 'new-regression', false],
    ['lost', 'lost-benefit', false],
    ['gained', 'gained-benefit', true],
  ]);
  assert.equal(transitions.revisionChangedPairs, 1);
});

test('regression transitions need decided evidence before they count as resolved', () => {
  const preference = skill().preference;
  const worse = { ...preference, direction: 'worse', netWin: -1 };
  const current = [
    ['missing', { preference: null }, 'insufficient', 'other-change'],
    ['activation', { activationContract: { evaluated: true, passed: false } },
      'activation-contract-failed', 'other-change'],
    ['neutral', { preference: { ...preference, direction: 'none' } },
      'unproven', 'resolved-regression'],
    ['favorable', {}, 'worth', 'gained-benefit'],
  ];
  const entries = current.flatMap(([name, overrides]) => [
    entry('2026-10-10T00:00:00Z', skill({ skill: name, preference: worse })),
    entry('2026-10-17T00:00:00Z', skill({ skill: name, ...overrides })),
  ]);
  const report = buildReport({
    dashboard: { entries }, workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  const changes = new Map(report.comparison.statusTransitions.changes.map(change =>
    [change.skill, [change.from, change.to, change.category]]));
  for (const [name, , status, category] of current) {
    assert.deepEqual(changes.get(name), ['regression', status, category]);
  }
  assert.equal(report.comparison.statusTransitions.categories['resolved-regression'], 1);
});

test('preserves every matched status change for plugin details', () => {
  const preference = skill().preference;
  const worse = { ...preference, direction: 'worse', netWin: -1 };
  const entries = Array.from({ length: 51 }, (_, index) => {
    const name = `changed-${String(index).padStart(2, '0')}`;
    return [
      entry('2026-10-10T00:00:00Z', skill({ skill: name })),
      entry('2026-10-17T00:00:00Z', skill({ skill: name, preference: worse })),
    ];
  }).flat();
  const report = buildReport({
    dashboard: { entries }, workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  const transitions = report.comparison.statusTransitions;
  assert.equal(transitions.categories['new-regression'], 51);
  assert.equal(transitions.changesTotal, 51);
  assert.equal(transitions.changes.length, 51);
  assert.equal(transitions.changes[50].skill, 'changed-50');
});

test('infrastructure issues list workflow causes with fixed tracking, then measurement gaps', () => {
  const report = buildReport({
    dashboard: { entries: [
      entry('2026-10-10T00:00:00Z', skill(), 'old-executor'),
      entry('2026-10-17T00:00:00Z', skill({ preference: { ...skill().preference, conclusive: false } })),
    ] },
    workflowRuns: [
      { id: 1, created_at: '2026-10-17T00:00:00Z', conclusion: 'failure', html_url: 'https://github.com/dotnet/skills/actions/runs/1' },
    ],
    failedJobs: [
      { runId: 1, messages: ['Could not resolve AGENTVIZ branch main'] },
      { runId: 1, messages: ['No healthy Copilot PAT pool entry was found'] },
      { runId: 1, messages: ['something new'] },
    ],
    windowEnd: '2026-10-21T17:00:00Z',
  });
  const items = report.infrastructureIssues.items;
  assert.deepEqual(items.map(item => [item.kind, item.category]), [
    ['workflow-failure', 'copilot-pool-exhausted'],
    ['workflow-failure', 'replay-viewer-unavailable'],
    ['workflow-failure', 'unclassified'],
    ['measurement-gap', 'insufficient:measurement-incomplete'],
    ['measurement-gap', 'missing-pairs'],
    ['measurement-gap', 'nonconclusive-results'],
  ]);
  assert.deepEqual(items[1].tracking, { url: 'https://github.com/dotnet/skills/pull/1417', scope: 'fix' });
  assert.equal(items[0].tracking, null);
  assert.equal(items[2].tracking, null);
  assert.equal(items[1].evidence, '1 failed job(s) in 1 of 1 scheduled run(s), last seen 2026-10-17T00:00:00.000Z');
  assert.ok(items.every(item => item.impact));
  assert.ok(items.every(item => item.state === 'open'));
});

test('infrastructure causes resolve only when every occurrence predates the tracking fix merge', () => {
  const probe = 'Copilot PAT pool entry 5 failed its gpt-5.6-terra availability probe with an unexpected non-rate-limit error';
  const build = createdAt => buildReport({
    dashboard: { entries: [] },
    workflowRuns: [
      { id: 1, created_at: '2026-11-24T07:09:41Z', conclusion: 'failure', html_url: 'https://github.com/dotnet/skills/actions/runs/1' },
      { id: 2, created_at: createdAt, conclusion: 'failure', html_url: 'https://github.com/dotnet/skills/actions/runs/2' },
    ],
    failedJobs: [
      { runId: 1, messages: [probe] },
      { runId: 1, messages: [probe] },
      { runId: 2, messages: ['Could not resolve AGENTVIZ branch main'] },
    ],
    windowEnd: '2026-11-30T23:00:00Z',
  }).infrastructureIssues.items;

  const resolved = build('2026-11-25T00:00:00Z');
  assert.deepEqual(resolved.map(item => [item.category, item.state]), [
    ['replay-viewer-unavailable', 'open'],
    ['replaced-model-availability-probe', 'resolved'],
  ]);
  assert.equal(resolved[1].tracking.url, 'https://github.com/dotnet/skills/pull/1403');
  assert.match(resolved[1].evidence, /last seen 2026-11-24T07:09:41\.000Z$/);

  const recurred = buildReport({
    dashboard: { entries: [] },
    workflowRuns: [{ id: 3, created_at: '2026-11-27T00:00:00Z', conclusion: 'failure', html_url: 'https://github.com/dotnet/skills/actions/runs/3' }],
    failedJobs: [{ runId: 3, messages: [probe] }],
    windowEnd: '2026-11-30T23:00:00Z',
  }).infrastructureIssues.items;
  assert.deepEqual(recurred.map(item => [item.category, item.state]), [['replaced-model-availability-probe', 'recurred-after-fix']]);

  // Current and unchanged models have no known fix, even before #1403 merged.
  for (const model of ['gpt-6.1-terra', 'gpt-6-astra', 'claude-opus-5.5']) {
    const generic = buildReport({
      dashboard: { entries: [] },
      workflowRuns: [{ id: 4, created_at: '2026-11-24T07:09:41Z', conclusion: 'failure', html_url: 'https://github.com/dotnet/skills/actions/runs/4' }],
      failedJobs: [{ runId: 4, messages: [`Copilot PAT pool entry 5 failed its ${model} availability probe with an unexpected non-rate-limit error`] }],
      windowEnd: '2026-11-30T23:00:00Z',
    }).infrastructureIssues.items;
    assert.deepEqual(generic.map(item => [item.category, item.state, item.tracking]), [['judge-availability-probe', 'open', null]], model);
  }
});

test('week comparisons match full model pairs and separate new and missing coverage', () => {
  const report = buildReport({
    dashboard: { entries: [
      entry('2026-10-10T00:00:00Z', skill()),
      entry('2026-10-10T00:00:00Z', skill(), 'old-executor'),
      entry('2026-10-17T00:00:00Z', skill()),
      entry('2026-10-17T00:00:00Z', skill(), 'new-executor'),
      entry('2026-10-17T00:00:00Z', skill(), 'executor', 'new-judge'),
      { ...entry('2026-10-17T00:00:00Z', skill()), plugin: 'other-plugin' },
      entry('2026-10-17T00:00:00Z', skill({ skill: 'other-skill' })),
    ] },
    workflowRuns: [], windowEnd: '2026-10-21T17:00:00Z',
  });
  assert.equal(report.comparison.matched.length, 1);
  assert.deepEqual(report.comparison.matched[0],
    { plugin: 'plugin', skill: 'example', model: 'executor', judge: 'judge' });
  assert.equal(report.comparison.added.length, 4);
  assert.equal(report.comparison.missing.length, 1);
  assert.equal(report.comparison.missing[0].model, 'old-executor');
});

test('resource overhead compares treatment with baseline and ranks by token overhead', () => {
  const heavy = skill({
    skill: 'heavy',
    activationExpected: 10,
    activationFired: 8,
    baseline: { n: 10, timeMs: 1000, tokens: 100, tokensIn: 90, tokensOut: 10, cacheRead: 40 },
    treatment: { n: 10, timeMs: 1500, tokens: 150, tokensIn: 130, tokensOut: 20, cacheRead: 60 },
  });
  const lean = skill({ skill: 'lean', activationExpected: 10, activationFired: 10 });
  const sparse = skill({
    skill: 'sparse',
    baseline: { n: 4, timeMs: 1000, tokens: 100 },
    treatment: { n: 4, timeMs: 1000, tokens: 400 },
  });
  const report = buildReport({
    dashboard: {
      entries: [
        entry('2026-10-17T00:00:00Z', heavy),
        entry('2026-10-17T00:00:00Z', lean),
        entry('2026-10-17T00:00:00Z', sparse),
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });

  const result = report.current.plugins[0].skills.find(item => item.skill === 'heavy');
  assert.equal(result.tokenOverheadRatio, 0.5);
  assert.equal(result.durationOverheadRatio, 0.5);
  assert.equal(result.activationRate, 0.8);
  assert.deepEqual(result.treatmentTokenSplit, { input: 130, output: 20, cacheRead: 60 });
  assert.equal(report.current.plugins[0].skills.find(item => item.skill === 'lean').tokenOverheadRatio, -0.2);
  assert.deepEqual(report.current.signals.highestTokenOverhead.map(item => item.skill), ['heavy', 'lean']);
  assert.deepEqual(report.current.signals.lowestTokenOverhead.map(item => item.skill), ['lean', 'heavy']);
  assert.equal(typeof report.current.tokenOverheadRatio, 'number');
});

test('activation rate uses expected activations, not paired cost telemetry', () => {
  const report = buildReport({
    dashboard: {
      entries: [
        entry('2026-10-17T00:00:00Z', skill({
          skill: 'partial-telemetry',
          activationExpected: 10,
          activationFired: 8,
          treatment: { n: 5, timeMs: 800, tokens: 80 },
        })),
        entry('2026-10-17T00:00:00Z', skill({
          skill: 'dormant-only',
          activationExpected: 0,
          activationFired: 0,
        })),
      ],
    },
    workflowRuns: [],
    windowEnd: '2026-10-21T17:00:00Z',
  });
  const find = name => report.current.plugins[0].skills.find(item => item.skill === name);

  assert.equal(find('partial-telemetry').activationRate, 0.8);
  assert.equal(find('dormant-only').activationRate, null);
});
