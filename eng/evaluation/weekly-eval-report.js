const fs = require('node:fs');

const STATUSES = [
  'worth', 'tradeoff', 'preference-only', 'unproven', 'regression',
  'completion-regression', 'insufficient', 'activation-contract-failed',
];
const SKILL_COLUMNS = [
  'Skill', 'Category', 'Pair statuses', 'Key evidence', 'Conclusive', 'Pass T/B',
  'Tokens T/B', 'Time T/B', 'Change vs prior week', 'Next step',
];
const EDITORIAL_BYTES = 1500;
const REPORT_BYTES = 65000;
const SHA = /^[a-f0-9]{40}$/;

const text = value => String(value ?? 'unavailable').replace(/[\r\n|]/g, ' ')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;');
const label = value => text(value).replaceAll('-', ' ');
const table = (columns, rows) => [
  `| ${columns.join(' | ')} |`,
  `| ${columns.map(() => '---').join(' | ')} |`,
  ...rows.map(row => `| ${row.map(text).join(' | ')} |`),
].join('\n');
const section = (heading, ...parts) => [`### ${heading}`, ...parts].join('\n\n');
const details = (heading, body) => `<details><summary>${text(heading)}</summary>\n\n${body}\n\n</details>`;
const collapsed = (heading, ...parts) => details(heading, section(heading, ...parts));
const percent = (ratio, signed = false) => Number.isFinite(ratio)
  ? `${signed && ratio > 0 ? '+' : ''}${(100 * ratio).toFixed(1)}%` : 'unavailable';
const seconds = ms => Number.isFinite(ms) ? (ms / 1000).toFixed(1) : 'unavailable';
const tokens = value => Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : 'unavailable';
const counts = items => Object.entries(items).map(([name, count]) => `${label(name)}: ${count}`).join('; ') || 'none';
const name = skill => `${text(skill.plugin)}/${text(skill.skill)}`;
const pair = item => `${text(item.model)} / ${text(item.judge)}`;
const wtl = item => [item.wins, item.ties, item.losses].every(Number.isFinite)
  ? `${item.wins}/${item.ties}/${item.losses}` : 'unavailable';
const pValue = item => Number.isFinite(item.pValue) ? Number(item.pValue.toPrecision(3)) : 'unavailable';
const list = rows => rows.length ? rows.map(row => `- ${row}`).join('\n') : 'None this week.';

function githubLink(labelText, url) {
  if (!/^https:\/\/github\.com\/[a-zA-Z0-9._/-]+$/.test(url ?? '')) {
    throw new Error('Invalid weekly report evidence link');
  }
  return `[${labelText}](${url})`;
}

function focusSections(current, previous, contract) {
  const focus = current.skillFocus;
  const doing = focus.doingWell.map((skill, i) => {
    const best = skill.bestPair;
    return [i + 1, name(skill), `${skill.favorablePairs} of ${skill.pairCount}`, pair(best),
      best.status, `${wtl(best)}; net ${percent(best.netWin, true)}; p=${pValue(best)}; tokens ${percent(best.tokenOverheadRatio, true)}`];
  });
  const attention = focus.needsAttention.map((skill, i) => {
    const example = skill.examplePair;
    const evidence = skill.issue === 'completion-regression'
      ? `${skill.completionRegressionResults} selected latest results`
      : `${skill.affectedPairs} of ${skill.pairCount}; ${pair(example)}; ${wtl(example)}; net ${percent(example.netWin, true)}`;
    return [i + 1, name(skill), label(skill.issue), evidence, skill.nextStep, ''];
  });
  const glance = section('This week at a glance',
    text(contract.skillFocus),
    `**Skills doing well** — ${doing.length} of ${focus.doingWellTotal} shown.${doing.length ? '' : ' None this week.'}`,
    table(['#', 'Skill', 'Favorable pairs', 'Best pair', 'Status', 'Evidence (W/T/L)'], doing),
    `**Skills that need attention** — ${attention.length} of ${focus.needsAttentionTotal} shown.${attention.length ? '' : ' None this week.'}`,
    table(['#', 'Skill', 'Issue', 'Evidence', 'Recommended next step', 'Impact and tracking'], attention),
    `Attention totals: ${counts(focus.needsAttentionByIssue)}. Unproven: ${focus.unprovenTotal}. Insufficient: ${focus.insufficientTotal}.`);

  const compare = (title, rows) => table([title, 'Current', 'Prior'], rows);
  const c = current.valueSummary;
  const p = previous.valueSummary;
  const value = compare('Skill value', [
    ...STATUSES.map(status => [status, c.statusCounts[status] ?? 0, p.statusCounts[status] ?? 0]),
    ['Decided pairs', c.decidedPairs, p.decidedPairs],
    ['Favorable pairs', c.favorablePairs, p.favorablePairs],
    ['Favorable rate of decided pairs', percent(c.favorableRateOfDecided), percent(p.favorableRateOfDecided)],
  ]);
  const health = current.measurementHealth;
  const prior = previous.measurementHealth;
  const reasons = [...new Set([...Object.keys(health.insufficientPairsByReason),
    ...Object.keys(prior.insufficientPairsByReason)])].sort();
  const measurement = compare('Measurement health', [
    ...[['Retained results', 'retainedResults'], ['Conclusive results', 'conclusiveResults'],
      ['Nonconclusive results', 'nonconclusiveResults'],
      ['Underpowered conclusive results', 'underpoweredConclusiveResults'],
      ['Activation contract failed pairs', 'activationContractFailedPairs']]
      .map(([title, key]) => [title, health[key], prior[key]]),
    ['Conclusive rate', percent(health.conclusiveRate), percent(prior.conclusiveRate)],
    ...reasons.map(reason => [`Insufficient: ${reason}`, health.insufficientPairsByReason[reason] ?? 0,
      prior.insufficientPairsByReason[reason] ?? 0]),
  ]);
  return [glance, section('High-level stats', text(contract.valueSummary), value,
    text(contract.measurementHealth), measurement,
    `Current: ${current.models.length} executor models and ${current.judgeModels.length} judges. ` +
    `Prior: ${previous.models.length} executor models and ${previous.judgeModels.length} judges. ` +
    'These totals mix evaluated revisions. Retained results may include manual main-branch evaluations. ' +
    'Shared workflow counts include only scheduled runs. AI Credits are unavailable.')];
}

function pluginSections(current, transitions) {
  const { doingWell, needsAttention, skills } = current.skillFocus;
  const rank = new Map([
    ...doingWell.map((skill, index) => [name(skill), `: doing well #${index + 1}`]),
    ...needsAttention.map((skill, index) => [name(skill), `: attention #${index + 1}`]),
  ]);
  const changes = new Map();
  const pairs = new Map();
  const nextSteps = new Map();
  for (const change of transitions.changes) {
    const key = name(change);
    const identity = pair(change);
    if (!pairs.has(identity)) pairs.set(identity, pairs.size + 1);
    if (!changes.has(key)) changes.set(key, []);
    changes.get(key).push(`P${pairs.get(identity)}: ${change.from} to ${change.to}`);
  }
  const plugins = current.plugins.map(plugin => {
    const selected = skills.filter(skill => skill.plugin === plugin.plugin);
    const scope = new Map(plugin.skills.map(skill => [skill.skill, skill]));
    const rows = selected.map(skill => {
      const sample = scope.get(skill.skill);
      if (!sample) throw new Error(`Missing retained diagnostics for ${name(skill)}`);
      const example = skill.bestPair ?? skill.examplePair;
      const evidence = skill.issue === 'completion-regression'
        ? `${skill.completionRegressionResults} selected latest results`
        : skill.issue === 'insufficient' ? label(skill.insufficientReason)
        : `${pair(example)}; ${wtl(example)}; net ${percent(example.netWin, true)}; p=${pValue(example)}; tokens ${percent(example.tokenOverheadRatio, true)}`;
      if (!nextSteps.has(skill.nextStep)) nextSteps.set(skill.nextStep, nextSteps.size + 1);
      return [skill.skill, `${skill.issue ? label(skill.issue) : 'Doing well'}${rank.get(name(skill)) ?? ''}`,
        counts(skill.statusCounts), evidence, `${sample.publishedConclusiveResults}/${sample.publishedResults}`,
        `${percent(sample.treatmentPassRate)} / ${percent(sample.baselinePassRate)}`,
        `${tokens(sample.averageTreatmentTokens)} / ${tokens(sample.averageBaselineTokens)}`,
        `${seconds(sample.averageTreatmentDurationMs)} / ${seconds(sample.averageBaselineDurationMs)}`,
        changes.get(name(skill))?.join('; ') ?? 'none recorded', `A${nextSteps.get(skill.nextStep)}`];
    });
    const categories = {};
    for (const skill of selected) {
      const category = skill.issue ?? 'Doing well';
      categories[category] = (categories[category] ?? 0) + 1;
    }
    return details(`${plugin.plugin} — ${selected.length} skills; ${counts(categories)}`, table(SKILL_COLUMNS, rows));
  });
  if (!plugins.length) return ['none this week'];
  return [
    ...(pairs.size ? [details('Executor / judge pair key',
      list([...pairs].map(([identity, number]) => `P${number}: ${identity}`)))] : []),
    details('Recommended next steps',
      list([...nextSteps].map(([step, number]) => `A${number}: ${text(step)}`))),
    ...plugins,
  ];
}

function renderReport(evidence, dataSha, priorReports) {
  if (evidence?.schemaVersion !== 1 || typeof dataSha !== 'string' || !SHA.test(dataSha)
    || !Number.isSafeInteger(priorReports) || priorReports < 0) {
    throw new Error('Invalid weekly report evidence provenance');
  }
  const { current, previous, comparison, metricContract, workflowRuns, infrastructureIssues, weekKey } = evidence;
  const transitions = comparison.statusTransitions;
  const { signals } = current;
  const pairResult = item => `${name(item)} (${pair(item)}), ${text(item.assessment.status)}: ` +
    `${wtl(item.assessment.evidence ?? {})}, net ${percent(item.assessment.evidence?.netWin, true)}, ` +
    `p=${pValue(item.assessment.evidence ?? {})}, tokens ${percent(item.tokenOverheadRatio, true)}, ` +
    `time ${percent(item.durationOverheadRatio, true)}`;
  const runRows = workflowRuns.references.map(run => [
    githubLink(run.id, run.url), run.createdAt, run.conclusion, run.headSha?.slice(0, 12), counts(run.failedJobCauses),
  ]);
  const healthRows = infrastructureIssues.items.map(issue => [
    issue.description, issue.evidence,
    `${issue.impact} ${issue.tracking ? githubLink(
      issue.state === 'resolved' ? 'resolved by fix' :
        issue.state === 'recurred-after-fix' ? 'recurred after fix' : 'tracked',
      issue.tracking.url,
    ) : 'Not tracked.'}`,
  ]);
  const intro = section(`Weekly evaluation report - \`${weekKey}\``,
    `**Current:** ${current.start} to ${current.end}. **Prior:** ${previous.start} to ${previous.end}.`,
    `**Scope:** ${current.plugins.length} plugins and ${current.skillFocus.skillCount} skills or custom agents. ` +
    `Skill evidence excludes the workflow package population. ${evidence.scope.workflowRuns}`);
  const overview = [
    ...focusSections(current, previous, metricContract),
    section('Evaluation run health',
      `${workflowRuns.count} scheduled runs (${counts(workflowRuns.conclusions)}). ` +
      `Mean completed run duration: ${seconds(workflowRuns.averageDurationMs)} seconds. ` +
      `A failed job makes the run fail, but completed jobs can still publish usable results. ` +
      `Missing outputs reduce coverage; replay-viewer failure alone does not invalidate retained results. ${text(metricContract.expectedCoverage)}`,
      ...(workflowRuns.failedJobsAvailable ? [] : ['Failure annotations are unavailable.']),
      table(['Issue', 'Failed jobs / affected runs or measurement count', 'Impact and tracking'], healthRows),
      details('Scheduled workflow runs', table(['Run', 'Date (UTC)', 'Conclusion', 'Revision', 'Failed job categories'], runRows))),
    section('Progress on matched pairs',
      `${transitions.matchedPairs} matched pairs; ${transitions.revisionChangedPairs} changed revision; ` +
      `${transitions.revisionUnknownPairs} had an unknown revision. Added coverage: ${comparison.added.length}; missing: ${comparison.missing.length}. ` +
      `A match holds plugin, skill, executor and judge constant, not the skill, scenario, grader, or harness revision. Transitions do not prove cause.`,
      table(['Transition', 'Pairs'], Object.entries(transitions.categories))),
  ];
  const methodology = collapsed('Methodology and evidence limits',
    'Two seven-day windows from the official dashboard snapshot and scheduled evaluation runs in GitHub Actions. ' +
    'Published results group by plugin, skill, executor and judge. Missing outputs and revisions limit coverage and repeatability.',
    `${priorReports} prior published comments were available for context. They are not current evaluation evidence.`,
    list([
      metricContract.differentiation, metricContract.preferenceLoss, metricContract.completionRegression,
      metricContract.publishedResultReliability, metricContract.passRate, metricContract.resourceDeduplication,
      metricContract.insufficientReason, metricContract.aiCredits,
    ].map(text)));
  const reportSections = [
    ...overview,
    collapsed('Most and least differentiated skills versus baseline',
      'Baseline runs the same task without the skill. W/T/L means wins/ties/losses.',
      ...[['Most differentiated', signals.mostDifferentiated], ['Least differentiated', signals.leastDifferentiated],
        ['Treatment below baseline', signals.treatmentBelowBaseline]]
        .flatMap(([title, items]) => [`**${title}**`, list(items.map(pairResult))])),
    collapsed('Plugin and skill details',
      'T/B means treatment / baseline. Pass, token and time values are descriptive window averages; time is in seconds. ' +
      'P-values use up to three significant digits. Use the keys below to read pair and next-step codes.',
      ...pluginSections(current, transitions)),
    collapsed('Resource use: tokens and time',
      `Window averages: ${tokens(current.averageTreatmentTokens)} / ${tokens(current.averageBaselineTokens)} tokens; ` +
      `${seconds(current.averageTreatmentDurationMs)} / ${seconds(current.averageBaselineDurationMs)} seconds. ` +
      `Tokens are input plus output; cache telemetry is separate. AI Credits and cost are unavailable. ` +
      `Only comparable results for the same skill, executor, judge and revision support resource trends.`,
      ...[['Highest token overhead', signals.highestTokenOverhead], ['Lowest token overhead', signals.lowestTokenOverhead]]
        .flatMap(([title, items]) => [`**${title}**`, list(items.map(item => `${pairResult(item)}; paired samples T/B: ` +
          `${item.treatment.n}/${item.baseline.n}`))])),
    methodology,
  ];
  return {
    version: 1, weekKey, dataSha, windowEnd: current.end, intro, reportSections,
    editorialBrief: [intro, ...overview, methodology].join('\n\n'),
    defaults: {
      executive_insights: `${current.valueSummary.favorablePairs} of ${current.valueSummary.decidedPairs} decided pairs show benefit. ` +
        `${current.skillFocus.needsAttentionTotal} skills have a completion, preference, or activation signal that needs investigation.`,
      recommendations: 'Use the ranked attention table for evaluation and skill triage. Use the run health table for infrastructure investigation.',
      trends: `${transitions.matchedPairs} pairs match the prior window; ${transitions.revisionChangedPairs} changed revision. Do not infer cause from status changes.`,
    },
  };
}

function assembleReport(output, template) {
  const [item] = Array.isArray(output?.items) ? output.items : [];
  if (output?.items?.length !== 1 || item?.type !== 'publish_weekly_eval_report') {
    throw new Error('Expected exactly one weekly report output');
  }
  if (template?.version !== 1 || typeof template.weekKey !== 'string' || !/^\d{4}-W\d{2}$/.test(template.weekKey)
    || typeof template.dataSha !== 'string' || !SHA.test(template.dataSha)
    || typeof template.windowEnd !== 'string' || !Number.isFinite(Date.parse(template.windowEnd))
    || typeof template.intro !== 'string' || !Array.isArray(template.reportSections)
    || template.reportSections.length !== 8 || template.reportSections.some(section => typeof section !== 'string')) {
    throw new Error('Invalid trusted weekly report template');
  }
  const editorial = (heading, key) => {
    const fallback = template.defaults?.[key];
    if (typeof fallback !== 'string') throw new Error('Missing trusted weekly report editorial default');
    const value = item[key];
    // Exclude Markdown/HTML syntax and encoded characters before publication normalization.
    const lines = typeof value === 'string' && Buffer.byteLength(value) <= EDITORIAL_BYTES
      ? value.split(/\r?\n/).map(line => line.trim().replace(/^[-*]\s+/, ''))
        .filter(line => /^[\p{L}\p{M}\p{N} .,:;'"’“”!?()%/+–—=-]+$/u.test(line)
          && !/\/\/|\bwww\./i.test(line)).slice(0, 5)
      : [];
    return section(heading, list(lines.length ? lines : [fallback]));
  };
  const body = [
    template.intro,
    editorial('Executive insights', 'executive_insights'),
    editorial('Recommendations', 'recommendations'),
    editorial('Trends', 'trends'),
    ...template.reportSections,
  ].join('\n\n');
  if (Buffer.byteLength(body) > REPORT_BYTES) throw new Error('Compiled weekly report exceeds 65,000 UTF-8 bytes');
  const parts = Array(8).fill('');
  let index = 0;
  let size = 0;
  for (const character of body) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > 9000) {
      index++;
      size = 0;
    }
    parts[index] += character;
    size += bytes;
  }
  return {
    ...output,
    items: [{
      type: item.type, week_key: template.weekKey, data_sha: template.dataSha, window_end: template.windowEnd,
      ...Object.fromEntries(parts.map((part, i) => [`body_${i + 1}`, part])),
    }],
  };
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'render' && args.length === 5) {
    const [evidencePath, dataSha, commentsPath, templatePath, briefPath] = args;
    const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
    const comments = JSON.parse(fs.readFileSync(commentsPath, 'utf8'));
    if (!Array.isArray(comments)) throw new Error('Invalid prior weekly report comments');
    const { editorialBrief, ...template } = renderReport(evidence, dataSha, comments.length);
    const largestField = `${'x'.repeat(299)}\n`.repeat(4) + 'x'.repeat(300);
    assembleReport({ items: [{
      type: 'publish_weekly_eval_report', executive_insights: largestField,
      recommendations: largestField, trends: largestField,
    }] }, template);
    fs.writeFileSync(templatePath, JSON.stringify(template));
    fs.writeFileSync(briefPath, editorialBrief);
  } else if (command === 'assemble' && args.length === 2) {
    const [outputPath, templatePath] = args;
    const output = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
    fs.writeFileSync(outputPath, JSON.stringify(assembleReport(output, template)));
  } else {
    throw new Error('Invalid weekly report render or assembly arguments');
  }
}

module.exports = { renderReport, assembleReport };
