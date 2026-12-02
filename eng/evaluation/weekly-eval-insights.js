#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const skillValue = require('../dashboard/skill-value.js');

const DAY_MS = 24 * 60 * 60 * 1000;
const RANKING_SIZE = 5;
const MAX_RUN_REFERENCES = 14;

function parseArgs(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key?.startsWith('--') || value === undefined) {
      throw new Error(`Invalid argument near ${key ?? '<end>'}`);
    }
    values[key.slice(2)] = value;
  }
  return values;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function readJsonLines(filePath) {
  return fs.readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(line => line.trim())
    .map(line => JSON.parse(line));
}

function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function round(value, digits = 4) {
  if (value === null || !Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function flattenWorkflowRuns(input) {
  const pages = Array.isArray(input) ? input : [input];
  return pages.flatMap(page => Array.isArray(page?.workflow_runs) ? page.workflow_runs : []);
}

function hasNativeOutcomeEvidence(skill) {
  return typeof skill.completionRegressed === 'boolean'
    && typeof skill.targetActivationFailed === 'boolean';
}

function isDifferentiated(skill) {
  const preference = skill.preference;
  if (!preference || preference.conclusive !== true || preference.underpowered === true) {
    return false;
  }
  const alpha = Number.isFinite(preference.alpha) ? preference.alpha : 0.05;
  return preference.direction === 'better'
    && preference.practicalPassed === true
    && Number.isFinite(preference.pValue)
    && preference.pValue <= alpha
    && hasNativeOutcomeEvidence(skill)
    && skill.completionRegressed === false
    && skill.targetActivationFailed === false
    && skill.activationContract?.evaluated === true
    && skill.activationContract.passed === true;
}

function isPreferenceLoss(skill) {
  const preference = skill.preference;
  if (!preference || preference.conclusive !== true || preference.underpowered === true) {
    return false;
  }
  const alpha = Number.isFinite(preference.alpha) ? preference.alpha : 0.05;
  return preference.direction === 'worse'
    && preference.practicalPassed === true
    && Number.isFinite(preference.pValue)
    && preference.pValue <= alpha
    && hasNativeOutcomeEvidence(skill)
    && skill.completionRegressed === false
    && skill.targetActivationFailed === false
    && skill.activationContract?.evaluated === true
    && skill.activationContract.passed === true;
}

function classify(skill) {
  if (skill.completionRegressed === true) return 'completion-regression';
  if (skill.targetActivationFailed === true) return 'activation-failed';
  if (skill.activationContract?.passed === false) return 'activation-failed';
  if (!skill.preference || skill.preference.conclusive !== true) return 'nonconclusive';
  if (!hasNativeOutcomeEvidence(skill)) return 'native-outcome-unverified';
  if (skill.activationContract?.evaluated !== true) return 'activation-unverified';
  if (skill.preference.underpowered === true) return 'underpowered';
  if (isDifferentiated(skill)) return 'differentiated';
  if (isPreferenceLoss(skill)) return 'preference-loss';
  return 'no-change';
}

function weightedMetric(records, arm, field) {
  let total = 0;
  let count = 0;
  for (const record of records) {
    const metrics = record.skill[arm];
    const n = Number(metrics?.n);
    const value = Number(metrics?.[field]);
    if (n > 0 && Number.isFinite(value)) {
      total += value * n;
      count += n;
    }
  }
  return {
    n: count,
    value: count > 0 ? total / count : null,
  };
}

function overheadRatio(treatment, baseline) {
  if (treatment === null || baseline === null || !(baseline > 0)) return null;
  return (treatment - baseline) / baseline;
}

// Denominator is scenarios expected to activate, so dormant scenarios and missing cost telemetry do not skew the rate.
function activationRate(records) {
  let fired = 0;
  let expected = 0;
  for (const record of records) {
    const expectedCount = Number(record.skill.activationExpected);
    const activations = Number(record.skill.activationFired);
    if (expectedCount > 0 && Number.isFinite(activations)) {
      fired += Math.min(Math.max(activations, 0), expectedCount);
      expected += expectedCount;
    }
  }
  return ratio(fired, expected);
}

function deduplicateMetricRecords(records) {
  const unique = new Map();
  for (const [index, record] of records.entries()) {
    const key = record.executionId
      ? [
        record.plugin,
        record.skill.skill,
        record.model,
        record.executionId,
      ].join('\u0000')
      : `legacy\u0000${index}`;
    const existing = unique.get(key);
    const pairedCount = Math.min(
      Number(record.skill.baseline?.n) || 0,
      Number(record.skill.treatment?.n) || 0,
    );
    const existingPairedCount = existing
      ? Math.min(
        Number(existing.skill.baseline?.n) || 0,
        Number(existing.skill.treatment?.n) || 0,
      )
      : -1;
    if (!existing || pairedCount > existingPairedCount) unique.set(key, record);
  }
  return [...unique.values()];
}

function aggregateSkill(records) {
  const metricRecords = deduplicateMetricRecords(records);
  const publishedResults = records.length;
  const publishedConclusiveResults =
    records.filter(record => record.skill.preference?.conclusive === true).length;
  const differentiatedResults = records.filter(record => isDifferentiated(record.skill)).length;
  const preferenceLossResults = records.filter(record => isPreferenceLoss(record.skill)).length;
  const completionRegressionResults =
    records.filter(record => record.skill.completionRegressed === true).length;
  const publishedNonconclusiveResults = publishedResults - publishedConclusiveResults;
  const underpoweredResults = records.filter(record => record.skill.preference?.underpowered === true).length;
  const poweredConclusiveResults = records.filter(record =>
    record.skill.preference?.conclusive === true
    && record.skill.preference?.underpowered !== true).length;
  const timedOutResults = records.filter(record => record.skill.timedOut === true).length;
  const activationFailures = records.filter(record =>
    record.skill.targetActivationFailed === true
    || record.skill.activationContract?.passed === false).length;
  const allPublishedViewsHavePassEvidence = records.length > 0
    && records.every(record => Number(record.skill.passTotal) > 0);
  const passTotal = records.reduce((sum, record) => sum + (Number(record.skill.passTotal) || 0), 0);
  const treatmentFailures = records.reduce(
    (sum, record) => sum + (Number(record.skill.treatmentFail) || 0),
    0,
  );
  const baselineFailures = records.reduce(
    (sum, record) => sum + (Number(record.skill.baselineFail) || 0),
    0,
  );
  const treatmentTime = weightedMetric(metricRecords, 'treatment', 'timeMs');
  const baselineTime = weightedMetric(metricRecords, 'baseline', 'timeMs');
  const treatmentTokens = weightedMetric(metricRecords, 'treatment', 'tokens');
  const baselineTokens = weightedMetric(metricRecords, 'baseline', 'tokens');
  const tokenSplit = arm => ({
    input: round(weightedMetric(metricRecords, arm, 'tokensIn').value, 1),
    output: round(weightedMetric(metricRecords, arm, 'tokensOut').value, 1),
    cacheRead: round(weightedMetric(metricRecords, arm, 'cacheRead').value, 1),
  });
  const statuses = [...new Set(records.map(record => classify(record.skill)))].sort();
  const models = [...new Set(records.map(record => record.model).filter(Boolean))].sort();
  const judgeModels = [...new Set(records.map(record => record.judgeModel).filter(Boolean))].sort();
  const flakyDimensions = [];
  const revisionStatuses = [];
  const recordsWithRevision = records.filter(record => revisionId(record) !== null);
  const variabilityComparable = recordsWithRevision.length === records.length;
  let modelSensitive = false;

  if (variabilityComparable) {
    for (const [revision, revisionRecords] of groupBy(
      recordsWithRevision,
      record => revisionId(record),
    )) {
      const stableDimensionStatuses = [];
      const statusesForRevision = [...new Set(
        revisionRecords.map(record => classify(record.skill)),
      )].sort();
      revisionStatuses.push({ revision, statuses: statusesForRevision });

      for (const [dimension, dimensionRecords] of groupBy(
        revisionRecords,
        record => `${record.model ?? 'unknown'}\u0000${record.judgeModel ?? 'unknown'}`,
      )) {
        const dimensionStatuses = [...new Set(
          dimensionRecords.map(record => classify(record.skill)),
        )].sort();
        if (dimensionStatuses.length > 1) {
          const [model, judgeModel] = dimension.split('\u0000');
          flakyDimensions.push({
            revision,
            model,
            judgeModel,
            statuses: dimensionStatuses,
          });
        } else if (dimensionStatuses.length === 1) {
          stableDimensionStatuses.push(dimensionStatuses[0]);
        }
      }

      if (new Set(stableDimensionStatuses).size > 1) {
        modelSensitive = true;
      }
    }
  }

  const treatmentPassRate = ratio(passTotal - treatmentFailures, passTotal);
  const baselinePassRate = ratio(passTotal - baselineFailures, passTotal);

  return {
    publishedResults,
    publishedConclusiveResults,
    publishedNonconclusiveResults,
    underpoweredResults,
    poweredConclusiveResults,
    differentiatedResults,
    preferenceLossResults,
    completionRegressionResults,
    publishedResultReliabilityRate: round(ratio(publishedConclusiveResults, publishedResults)),
    differentiationRate: round(ratio(differentiatedResults, publishedConclusiveResults)),
    treatmentPassRate: round(treatmentPassRate),
    baselinePassRate: round(baselinePassRate),
    passRateLift: treatmentPassRate === null || baselinePassRate === null
      ? null
      : round(treatmentPassRate - baselinePassRate),
    timedOutResults,
    activationFailures,
    metricObservationCount: metricRecords.length,
    averageTreatmentDurationMs: round(treatmentTime.value, 1),
    averageBaselineDurationMs: round(baselineTime.value, 1),
    averageTreatmentTokens: round(treatmentTokens.value, 1),
    averageBaselineTokens: round(baselineTokens.value, 1),
    treatmentTokenSplit: tokenSplit('treatment'),
    baselineTokenSplit: tokenSplit('baseline'),
    tokenOverheadRatio: round(overheadRatio(treatmentTokens.value, baselineTokens.value)),
    durationOverheadRatio: round(overheadRatio(treatmentTime.value, baselineTime.value)),
    activationRate: round(activationRate(metricRecords)),
    pairedScenarioCount: treatmentTime.n,
    models,
    judgeModels,
    statuses,
    flaky: flakyDimensions.length > 0,
    flakyDimensions,
    revisionStatuses,
    variabilityComparability: variabilityComparable ? 'known' : 'unknown',
    modelSensitive: flakyDimensions.length === 0 && modelSensitive,
    consistentlyPassing:
      publishedResults >= 2
      && publishedConclusiveResults === publishedResults
      && allPublishedViewsHavePassEvidence
      && treatmentFailures === 0,
    consistentlyDifferentiating:
      publishedResults >= 2
      && differentiatedResults === publishedResults
      && publishedConclusiveResults === publishedResults,
  };
}

function revisionId(record) {
  const commit = record?.commit;
  const id = typeof commit === 'string' ? commit : commit?.id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

function collectRecords(entries, startMs, endMs) {
  const records = [];
  for (const entry of entries) {
    if (!Number.isFinite(entry?.date) || entry.date < startMs || entry.date >= endMs) continue;
    for (const skill of entry.skills ?? []) {
      records.push({
        plugin: entry.plugin,
        model: entry.model,
        judgeModel: entry.judgeModel,
        executionId: entry.executionId,
        date: entry.date,
        commit: entry.commit,
        skill,
      });
    }
  }
  return records;
}

function groupBy(records, keySelector) {
  const groups = new Map();
  for (const record of records) {
    const key = keySelector(record);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return groups;
}

function compareSkillNames(left, right) {
  return left.plugin.localeCompare(right.plugin) || left.skill.localeCompare(right.skill);
}

function modelPairKey(row) {
  return JSON.stringify([row.plugin, row.skill, row.model, row.judge]);
}

// Mirrors aggregate's latest-result selection (date descending, first entry wins ties).
function latestNativeOutcomes(entries) {
  const latest = new Map();
  for (const entry of entries) {
    for (const skill of entry.skills ?? []) {
      const key = modelPairKey({
        plugin: entry.plugin,
        skill: skill.skill,
        model: entry.model || 'unknown',
        judge: entry.judgeModel || 'unknown',
      });
      const date = entry.date || 0;
      if (!latest.has(key) || date > latest.get(key).date) {
        latest.set(key, { date, skill });
      }
    }
  }
  return latest;
}

function dashboardRows(entries, startMs, endMs) {
  const windowEntries = entries.filter(entry =>
    Number.isFinite(entry.date) && entry.date >= startMs && entry.date < endMs);
  const nativeOutcomes = latestNativeOutcomes(windowEntries);
  return skillValue.aggregate(windowEntries)
    .map(row => {
      // The dashboard aggregate omits native outcomes; use the same latest result
      // to distinguish verified success, known failure, and missing evidence.
      const native = nativeOutcomes.get(modelPairKey(row))?.skill ?? {};
      const preferenceAssessment = skillValue.valueAssessment(row);
      let status = preferenceAssessment.status;
      if (native.completionRegressed === true) status = 'completion-regression';
      else if (native.targetActivationFailed === true) status = 'activation-contract-failed';
      else if (status !== 'activation-contract-failed' && !hasNativeOutcomeEvidence(native)) {
        status = 'insufficient';
      }
      const assessment = { ...preferenceAssessment, status };
      return {
        plugin: row.plugin,
        skill: row.skill,
        model: row.model,
        judge: row.judge,
        date: row.date,
        commit: revisionId(row),
        assessment,
        insufficientReason: status === 'insufficient'
          ? (!hasNativeOutcomeEvidence(native) ? 'native-outcome-unverified' : insufficientReason(row))
          : null,
        baseline: row.baseline,
        treatment: row.treatment,
        hasPass: row.hasPass,
        passTotal: row.passTotal,
        baseFail: row.baseFail,
        treatFail: row.treatFail,
        tokenOverheadRatio: assessment.cost ? assessment.cost.tokenRatio - 1 : null,
        durationOverheadRatio: assessment.cost ? assessment.cost.timeRatio - 1 : null,
        activationRate: row.activation,
      };
    });
}

function rankCost(rows) {
  const costed = rows.filter(row => row.assessment.cost !== null);
  return {
    highestTokenOverhead: [...costed]
      .sort((left, right) =>
        right.tokenOverheadRatio - left.tokenOverheadRatio || compareSkillNames(left, right))
      .slice(0, RANKING_SIZE),
    lowestTokenOverhead: [...costed]
      .sort((left, right) =>
        left.tokenOverheadRatio - right.tokenOverheadRatio || compareSkillNames(left, right))
      .slice(0, RANKING_SIZE),
  };
}

function rankSkills(rows) {
  const favorable = new Set(['worth', 'tradeoff', 'preference-only']);
  const byEffect = (left, right) =>
    (right.assessment.evidence?.netWin ?? 0) - (left.assessment.evidence?.netWin ?? 0)
    || modelPairKey(left).localeCompare(modelPairKey(right));
  return {
    mostDifferentiated: rows.filter(row => favorable.has(row.assessment.status))
      .sort(byEffect).slice(0, RANKING_SIZE),
    leastDifferentiated: rows
      .filter(row =>
        ['unproven', 'regression', 'completion-regression'].includes(row.assessment.status))
      .sort((left, right) => byEffect(right, left)).slice(0, RANKING_SIZE),
    treatmentBelowBaseline: rows.filter(row => row.assessment.status === 'regression')
      .sort((left, right) => byEffect(right, left)),
    insufficientEvidence: rows.filter(row => row.assessment.status === 'insufficient'),
    activationContractFailures: rows
      .filter(row => row.assessment.status === 'activation-contract-failed'),
  };
}

const FAVORABLE_STATUSES = new Set(['worth', 'tradeoff', 'preference-only']);
const FOCUS_SIZE = 10;
const INSUFFICIENT_REASONS = [
  'native-outcome-unverified',
  'activation-unverified',
  'no-preference-evidence',
  'measurement-incomplete',
  'too-few-trials',
];

// Mirrors the insufficient branches of skillValue.valueAssessment, in the same order.
// Callers use it only when the dashboard status is already 'insufficient'.
function insufficientReason(row) {
  if (row.activationContract?.evaluated !== true || row.activationContract.passed !== true) {
    return 'activation-unverified';
  }
  if (!row.preference) return 'no-preference-evidence';
  if (!row.preference.conclusive) return 'measurement-incomplete';
  if (row.preference.underpowered) return 'too-few-trials';
  return null;
}

const ATTENTION_ISSUES = [
  'completion-regression',
  'regression',
  'activation-contract-failed',
  'unproven',
  'insufficient',
];

const NEXT_STEPS = {
  'completion-regression':
    'Investigate the objective completion regression first; it overrides preference evidence.',
  regression:
    'Review the losing scenarios and the skill guidance; treatment was credibly worse than baseline.',
  'activation-contract-failed':
    'Fix the skill description routing or the eval activation expectation.',
  unproven:
    'Check that scenarios test guidance the model lacks without the skill. Do not retire the skill on this result alone.',
  'insufficient:activation-unverified': 'Add or repair activation contract evidence in the eval.',
  'insufficient:native-outcome-unverified':
    'Restore native completion and target activation outcome evidence before judging this pair.',
  'insufficient:no-preference-evidence': 'Restore preference grading output for this pair.',
  'insufficient:measurement-incomplete':
    'Repair or rerun the measurement; preference evidence was not conclusive.',
  'insufficient:too-few-trials': 'Add paired trials or scenarios.',
};

function pairEvidence(row) {
  const evidence = row.assessment.evidence;
  return {
    model: row.model,
    judge: row.judge,
    status: row.assessment.status,
    insufficientReason: row.insufficientReason,
    netWin: evidence?.netWin ?? null,
    wins: evidence?.wins ?? null,
    ties: evidence?.ties ?? null,
    losses: evidence?.losses ?? null,
    pValue: evidence?.pValue ?? null,
    alpha: evidence?.alpha ?? null,
    tokenOverheadRatio: row.tokenOverheadRatio,
    durationOverheadRatio: row.durationOverheadRatio,
  };
}

function countBy(items, keySelector) {
  const counts = {};
  for (const item of items) {
    const key = keySelector(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function byNetWin(direction) {
  return (left, right) =>
    direction * ((left.assessment.evidence?.netWin ?? 0) - (right.assessment.evidence?.netWin ?? 0))
    || modelPairKey(left).localeCompare(modelPairKey(right));
}

function skillFocus(rows) {
  const doingWell = [];
  const needsAttention = [];
  const skills = [];

  for (const pairs of groupBy(rows, row => JSON.stringify([row.plugin, row.skill])).values()) {
    const statusCounts = countBy(pairs, pair => pair.assessment.status);
    const withStatus = status => pairs.filter(pair => pair.assessment.status === status);
    const favorable = pairs.filter(pair => FAVORABLE_STATUSES.has(pair.assessment.status));
    const completionRegressionResults = withStatus('completion-regression').length;
    const summary = {
      plugin: pairs[0].plugin,
      skill: pairs[0].skill,
      pairCount: pairs.length,
      statusCounts,
      completionRegressionResults,
    };

    let issue = null;
    let affected = [];
    if (completionRegressionResults > 0) {
      issue = 'completion-regression';
      affected = withStatus('completion-regression').sort(byNetWin(1));
    } else if (withStatus('regression').length > 0) {
      issue = 'regression';
      affected = withStatus('regression').sort(byNetWin(1));
    } else if (withStatus('activation-contract-failed').length > 0) {
      issue = 'activation-contract-failed';
      affected = withStatus('activation-contract-failed');
    } else if (favorable.length === 0 && withStatus('unproven').length > 0) {
      issue = 'unproven';
      affected = withStatus('unproven').sort(byNetWin(1));
    } else if (favorable.length === 0) {
      issue = 'insufficient';
      affected = withStatus('insufficient');
    }

    if (issue === null) {
      const best = [...favorable].sort(byNetWin(-1))[0];
      const item = {
        ...summary,
        favorablePairs: favorable.length,
        bestPair: pairEvidence(best),
        issue: null,
        nextStep: 'Retain the guidance; confirm the favorable pairs on the next comparable run.',
      };
      doingWell.push(item);
      skills.push(item);
      continue;
    }

    let reason = null;
    if (issue === 'insufficient') {
      const reasons = countBy(affected, pair => pair.insufficientReason);
      reason = INSUFFICIENT_REASONS
        .reduce((top, candidate) => ((reasons[candidate] ?? 0) > (reasons[top] ?? 0) ? candidate : top));
    }
    const item = {
      ...summary,
      issue,
      insufficientReason: reason,
      nextStep: NEXT_STEPS[reason ? `${issue}:${reason}` : issue],
      affectedPairs: affected.length,
      examplePair: affected.length > 0 ? pairEvidence(affected[0]) : null,
    };
    skills.push(item);
    if (!['unproven', 'insufficient'].includes(issue)) needsAttention.push(item);
  }

  doingWell.sort((left, right) =>
    right.favorablePairs - left.favorablePairs
    || (right.bestPair.netWin ?? 0) - (left.bestPair.netWin ?? 0)
    || (left.bestPair.pValue ?? 1) - (right.bestPair.pValue ?? 1)
    || compareSkillNames(left, right));
  needsAttention.sort((left, right) =>
    ATTENTION_ISSUES.indexOf(left.issue) - ATTENTION_ISSUES.indexOf(right.issue)
    || (right.affectedPairs ?? right.completionRegressionResults)
      - (left.affectedPairs ?? left.completionRegressionResults)
    || compareSkillNames(left, right));

  return {
    skillCount: skills.length,
    skills: skills.sort(compareSkillNames),
    doingWellTotal: doingWell.length,
    doingWell: doingWell.slice(0, FOCUS_SIZE),
    needsAttentionTotal: needsAttention.length,
    needsAttentionByIssue: countBy(needsAttention, item => item.issue),
    needsAttention: needsAttention.slice(0, FOCUS_SIZE),
    unprovenTotal: skills.filter(item => item.issue === 'unproven').length,
    insufficientTotal: skills.filter(item => item.issue === 'insufficient').length,
  };
}

function valueSummary(rows) {
  const statusCounts = countBy(rows, row => row.assessment.status);
  const decided = rows.filter(row =>
    !['insufficient', 'activation-contract-failed'].includes(row.assessment.status));
  const favorable = rows.filter(row => FAVORABLE_STATUSES.has(row.assessment.status));
  return {
    pairCount: rows.length,
    statusCounts,
    decidedPairs: decided.length,
    favorablePairs: favorable.length,
    favorableRateOfDecided: round(ratio(favorable.length, decided.length)),
  };
}

function measurementHealth(records, rows) {
  const conclusive = records.filter(record => record.skill.preference?.conclusive === true).length;
  return {
    retainedResults: records.length,
    conclusiveResults: conclusive,
    nonconclusiveResults: records.length - conclusive,
    underpoweredConclusiveResults:
      records.filter(record =>
        record.skill.preference?.conclusive === true
        && record.skill.preference?.underpowered === true).length,
    conclusiveRate: round(ratio(conclusive, records.length)),
    pairCount: rows.length,
    insufficientPairsByReason: countBy(
      rows.filter(row => row.assessment.status === 'insufficient'),
      row => row.insufficientReason,
    ),
    activationContractFailedPairs:
      rows.filter(row => row.assessment.status === 'activation-contract-failed').length,
    preferenceOnlyPairs: rows.filter(row => row.assessment.status === 'preference-only').length,
  };
}

const TRANSITION_CATEGORIES = [
  'new-regression',
  'lost-benefit',
  'gained-benefit',
  'resolved-regression',
  'other-change',
  'still-insufficient',
  'unchanged',
];

const REGRESSION_STATUSES = new Set(['regression', 'completion-regression']);

function transitionCategory(from, to) {
  if (REGRESSION_STATUSES.has(to) && !REGRESSION_STATUSES.has(from)) return 'new-regression';
  if (FAVORABLE_STATUSES.has(from) && !FAVORABLE_STATUSES.has(to)) return 'lost-benefit';
  if (!FAVORABLE_STATUSES.has(from) && FAVORABLE_STATUSES.has(to)) return 'gained-benefit';
  if (REGRESSION_STATUSES.has(from) && to === 'unproven') return 'resolved-regression';
  if (from === to) return from === 'insufficient' ? 'still-insufficient' : 'unchanged';
  return 'other-change';
}

function statusTransitions(currentRows, previousRows) {
  const previousByKey = new Map(previousRows.map(row => [modelPairKey(row), row]));
  const categories = Object.fromEntries(TRANSITION_CATEGORIES.map(category => [category, 0]));
  const matrix = new Map();
  const changes = [];
  let revisionChanged = 0;
  let revisionUnknown = 0;
  for (const row of currentRows) {
    const prior = previousByKey.get(modelPairKey(row));
    if (!prior) continue;
    const from = prior.assessment.status;
    const to = row.assessment.status;
    const category = transitionCategory(from, to);
    categories[category] += 1;
    const matrixKey = `${from}\u0000${to}`;
    matrix.set(matrixKey, (matrix.get(matrixKey) ?? 0) + 1);
    const changedRevision = row.commit && prior.commit ? row.commit !== prior.commit : null;
    if (changedRevision === true) revisionChanged += 1;
    if (changedRevision === null) revisionUnknown += 1;
    if (!['unchanged', 'still-insufficient'].includes(category)) {
      changes.push({
        plugin: row.plugin,
        skill: row.skill,
        model: row.model,
        judge: row.judge,
        from,
        to,
        category,
        revisionChanged: changedRevision,
        previousNetWin: prior.assessment.evidence?.netWin ?? null,
        currentNetWin: row.assessment.evidence?.netWin ?? null,
      });
    }
  }
  changes.sort((left, right) =>
    TRANSITION_CATEGORIES.indexOf(left.category) - TRANSITION_CATEGORIES.indexOf(right.category)
    || modelPairKey(left).localeCompare(modelPairKey(right)));
  return {
    matchedPairs: Object.values(categories).reduce((sum, count) => sum + count, 0),
    categories,
    revisionChangedPairs: revisionChanged,
    revisionUnknownPairs: revisionUnknown,
    matrix: [...matrix.entries()]
      .map(([key, count]) => {
        const [from, to] = key.split('\u0000');
        return { from, to, count };
      })
      .sort((left, right) => right.count - left.count
        || left.from.localeCompare(right.from) || left.to.localeCompare(right.to)),
    changesTotal: changes.length,
    changes,
  };
}

function aggregateJudges(records) {
  return [...groupBy(records, record => record.judgeModel ?? 'unknown').entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([judgeModel, judgeRecords]) => {
      const aggregate = aggregateSkill(judgeRecords);
      return {
        judgeModel,
        publishedResults: aggregate.publishedResults,
        publishedConclusiveResults: aggregate.publishedConclusiveResults,
        differentiatedResults: aggregate.differentiatedResults,
        differentiationRate: aggregate.differentiationRate,
        preferenceLossResults: aggregate.preferenceLossResults,
        treatmentPassRate: aggregate.treatmentPassRate,
        baselinePassRate: aggregate.baselinePassRate,
        passRateLift: aggregate.passRateLift,
        models: aggregate.models,
      };
    });
}

function aggregateWindow(entries, startMs, endMs) {
  const records = collectRecords(entries, startMs, endMs);
  const byModelPair = dashboardRows(entries, startMs, endMs);
  const overall = aggregateSkill(records);
  const plugins = [];

  for (const [plugin, pluginRecords] of [...groupBy(records, record => record.plugin).entries()].sort()) {
    const skills = [];
    for (const [skill, skillRecords] of [...groupBy(pluginRecords, record => record.skill.skill).entries()].sort()) {
      skills.push({
        skill,
        ...aggregateSkill(skillRecords),
      });
    }
    const pluginAggregate = aggregateSkill(pluginRecords);
    plugins.push({
      plugin,
      ...pluginAggregate,
      flaky: skills.some(skill => skill.flaky),
      flakyDimensions: skills.flatMap(skill =>
        skill.flakyDimensions.map(dimension => ({ skill: skill.skill, ...dimension }))),
      modelSensitive: skills.some(skill => skill.modelSensitive),
      consistentlyPassing: skills.length > 0 && skills.every(skill => skill.consistentlyPassing),
      consistentlyDifferentiating:
        skills.length > 0 && skills.every(skill => skill.consistentlyDifferentiating),
      skills,
    });
  }

  const allSkills = plugins.flatMap(plugin =>
    plugin.skills.map(skill => ({ plugin: plugin.plugin, ...skill })));
  const descending = (field) => (left, right) =>
    (right[field] ?? Number.NEGATIVE_INFINITY) - (left[field] ?? Number.NEGATIVE_INFINITY);

  return {
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    publishedResults: records.length,
    publishedConclusiveResults:
      records.filter(record => record.skill.preference?.conclusive === true).length,
    publishedNonconclusiveResults:
      records.filter(record => record.skill.preference?.conclusive !== true).length,
    underpoweredResults: records.filter(record => record.skill.preference?.underpowered === true).length,
    differentiatedResults: records.filter(record => isDifferentiated(record.skill)).length,
    preferenceLossResults: records.filter(record => isPreferenceLoss(record.skill)).length,
    completionRegressionResults:
      records.filter(record => record.skill.completionRegressed === true).length,
    publishedResultReliabilityRate: round(ratio(
      records.filter(record => record.skill.preference?.conclusive === true).length,
      records.length,
    )),
    differentiationRate: round(ratio(
      records.filter(record => isDifferentiated(record.skill)).length,
      records.filter(record => record.skill.preference?.conclusive === true).length,
    )),
    models: [...new Set(records.map(record => record.model).filter(Boolean))].sort(),
    judgeModels: [...new Set(records.map(record => record.judgeModel).filter(Boolean))].sort(),
    byModelPair,
    valueSummary: valueSummary(byModelPair),
    measurementHealth: measurementHealth(records, byModelPair),
    skillFocus: skillFocus(byModelPair),
    treatmentPassRate: overall.treatmentPassRate,
    baselinePassRate: overall.baselinePassRate,
    passRateLift: overall.passRateLift,
    byJudge: aggregateJudges(records),
    averageTreatmentDurationMs: overall.averageTreatmentDurationMs,
    averageBaselineDurationMs: overall.averageBaselineDurationMs,
    averageTreatmentTokens: overall.averageTreatmentTokens,
    averageBaselineTokens: overall.averageBaselineTokens,
    treatmentTokenSplit: overall.treatmentTokenSplit,
    baselineTokenSplit: overall.baselineTokenSplit,
    tokenOverheadRatio: overall.tokenOverheadRatio,
    durationOverheadRatio: overall.durationOverheadRatio,
    activationRate: overall.activationRate,
    metricObservationCount: overall.metricObservationCount,
    pairedScenarioCount: overall.pairedScenarioCount,
    plugins,
    signals: {
      flaky: allSkills.filter(skill => skill.flaky)
        .sort((left, right) => left.plugin.localeCompare(right.plugin) || left.skill.localeCompare(right.skill)),
      consistentlyPassing: allSkills.filter(skill => skill.consistentlyPassing)
        .sort((left, right) => left.plugin.localeCompare(right.plugin) || left.skill.localeCompare(right.skill)),
      consistentlyDifferentiating: allSkills.filter(skill => skill.consistentlyDifferentiating)
        .sort((left, right) => left.plugin.localeCompare(right.plugin) || left.skill.localeCompare(right.skill)),
      preferenceLosses: allSkills.filter(skill => skill.preferenceLossResults > 0)
        .sort((left, right) =>
          right.preferenceLossResults - left.preferenceLossResults
          || left.plugin.localeCompare(right.plugin)
          || left.skill.localeCompare(right.skill)),
      completionRegressions: allSkills.filter(skill => skill.completionRegressionResults > 0)
        .sort((left, right) =>
          right.completionRegressionResults - left.completionRegressionResults
          || left.plugin.localeCompare(right.plugin)
          || left.skill.localeCompare(right.skill)),
      modelSensitive: allSkills.filter(skill => skill.modelSensitive)
        .sort((left, right) => left.plugin.localeCompare(right.plugin) || left.skill.localeCompare(right.skill)),
      slowest: allSkills.filter(skill => skill.averageTreatmentDurationMs !== null)
        .sort(descending('averageTreatmentDurationMs'))
        .slice(0, 10),
      highestTokenUse: allSkills.filter(skill => skill.averageTreatmentTokens !== null)
        .sort(descending('averageTreatmentTokens'))
        .slice(0, 10),
      leastReliable: allSkills
        .filter(skill =>
          skill.publishedResultReliabilityRate !== null
          && skill.publishedResultReliabilityRate < 1)
        .sort((left, right) =>
          left.publishedResultReliabilityRate - right.publishedResultReliabilityRate)
        .slice(0, 10),
      ...rankSkills(byModelPair),
      ...rankCost(byModelPair),
    },
  };
}

// Ordered: the probe message contains "non-rate-limit", and the pool-exhaustion message lists
// rate limiting only as one possible cause, so both must match before explicit rate limits.
// Tracking links are maintained here, not discovered by the report agent, so the report
// cannot invent them. Update them when a tracking pull request or issue changes.
const PIPELINE_RELIABILITY_PR = 'https://github.com/dotnet/skills/pull/1417';
const FAILURE_CATEGORIES = [
  {
    category: 'replaced-model-availability-probe',
    description: 'A Copilot token failed the availability probe for a model that #1403 replaced as unavailable.',
    impact: 'The job publishes no results for its targets, so coverage drops; retained results are unaffected.',
    // #1403 replaced only these unavailable models. A probe failure after its merge is a new problem.
    tracking: { url: 'https://github.com/dotnet/skills/pull/1403', scope: 'fix', mergedAt: '2026-11-24T09:20:17Z' },
    pattern: /\b(?:gpt-5\.6-terra|claude-opus-5) availability probe/i,
  },
  {
    category: 'judge-availability-probe',
    description: 'A Copilot token failed a model availability probe with a non-rate-limit service or configuration error.',
    impact: 'The job publishes no results for its targets, so coverage drops; retained results are unaffected.',
    // Generic probe failures have no known fix, so they stay open.
    tracking: null,
    pattern: /availability probe/i,
  },
  {
    category: 'copilot-pool-exhausted',
    description: 'No Copilot token in the pool was healthy: tokens lacked model access, were unavailable, were rate-limited, or timed out.',
    impact: 'The job publishes no results for its targets, so coverage drops; retained results are unaffected.',
    tracking: null,
    pattern: /No healthy Copilot PAT pool entry was found/i,
  },
  {
    category: 'rate-limit',
    description: 'The model service rate-limited the evaluation.',
    impact: 'Affected targets can publish fewer trials or no results.',
    tracking: null,
    pattern: /(?<!non-)rate[- ]limit/i,
  },
  {
    category: 'comparison-watchdog',
    description: 'The comparison watchdog expired, so partial results are discarded.',
    impact: 'The shard publishes no results, so coverage drops; retained results are unaffected.',
    tracking: { url: PIPELINE_RELIABILITY_PR, scope: 'partial' },
    pattern: /watchdog expired/i,
  },
  {
    category: 'evaluation-step-timeout',
    description: 'The evaluation step exceeded its time limit.',
    impact: 'The shard publishes no results, so coverage drops; retained results are unaffected.',
    tracking: { url: PIPELINE_RELIABILITY_PR, scope: 'fix' },
    pattern: /has timed out after/i,
  },
  {
    category: 'result-accounting-mismatch',
    description: 'Adapter results did not reconcile with the pre-run evaluation manifest, usually because stimuli timed out.',
    impact: 'The job publishes no results for its targets, so coverage drops; retained results are unaffected.',
    tracking: { url: PIPELINE_RELIABILITY_PR, scope: 'fix' },
    pattern: /accounting did not reconcile/i,
  },
  {
    category: 'replay-viewer-unavailable',
    description: 'The dashboard deployed, but the replay viewer source could not be resolved.',
    impact: 'None on evaluation data: results and the dashboard publish; only the run is marked failed.',
    tracking: { url: PIPELINE_RELIABILITY_PR, scope: 'fix' },
    pattern: /replay source|AGENTVIZ/i,
  },
];

const MEASUREMENT_GAPS = {
  'insufficient:native-outcome-unverified': {
    description: 'Model pairs without verified native completion and target activation outcomes.',
    impact: 'Neither skill benefit nor recovery can be judged until native outcome evidence exists.',
  },
  'nonconclusive-results': {
    description: 'Retained results whose preference evidence was not conclusive.',
    impact: 'These results cannot support any skill-value status.',
  },
  'insufficient:activation-unverified': {
    description: 'Model pairs without a passing, evaluated activation contract.',
    impact: 'Value cannot be judged until activation evidence exists.',
  },
  'insufficient:no-preference-evidence': {
    description: 'Model pairs with no preference evidence in the latest result.',
    impact: 'Value cannot be judged for these pairs.',
  },
  'insufficient:measurement-incomplete': {
    description: 'Model pairs whose latest preference evidence was not conclusive.',
    impact: 'Value cannot be judged until the measurement is repaired or rerun.',
  },
  'insufficient:too-few-trials': {
    description: 'Model pairs with conclusive but underpowered preference evidence.',
    impact: 'Value cannot be judged until more paired trials exist.',
  },
  'missing-pairs': {
    description: 'Model pairs present last week with no result this week.',
    impact: 'Week-over-week progress is unknown for these pairs.',
  },
  'preference-only-without-cost': {
    description: 'Favorable pairs without at least 5 token and time samples per arm.',
    impact: 'Benefit cannot be weighed against token and time cost.',
  },
};

function infrastructureIssues(workflowRuns, current, missingPairs) {
  const byCategory = new Map(FAILURE_CATEGORIES.map(item => [item.category, item]));
  const workflowIssues = workflowRuns.failureCauses.map(cause => {
    const definition = byCategory.get(cause.category);
    const tracking = definition?.tracking ?? null;
    const lastSeenMs = Date.parse(cause.lastSeenAt ?? '');
    const mergedMs = Date.parse(tracking?.mergedAt ?? '');
    let state = 'open';
    if (Number.isFinite(mergedMs) && Number.isFinite(lastSeenMs)) {
      state = lastSeenMs < mergedMs ? 'resolved' : 'recurred-after-fix';
    }
    return {
      kind: 'workflow-failure',
      category: cause.category,
      description: cause.description,
      count: cause.jobCount,
      evidence: `${cause.jobCount} failed job(s) in ${cause.runCount} of ${workflowRuns.count} scheduled run(s)` +
        (cause.lastSeenAt ? `, last seen ${cause.lastSeenAt}` : ''),
      impact: definition?.impact ?? 'Unknown; inspect the failed job annotations.',
      tracking,
      state,
    };
  });
  // Resolved causes still appear, but after everything that needs an update.
  const openWorkflowIssues = workflowIssues.filter(item => item.state !== 'resolved');
  const resolvedWorkflowIssues = workflowIssues.filter(item => item.state === 'resolved');
  const health = current.measurementHealth;
  const gapCounts = [
    ['nonconclusive-results', health.nonconclusiveResults,
      `${health.nonconclusiveResults} of ${health.retainedResults} retained result(s)`],
    ...INSUFFICIENT_REASONS.map(reason => [`insufficient:${reason}`,
      health.insufficientPairsByReason[reason] ?? 0,
      `${health.insufficientPairsByReason[reason] ?? 0} of ${health.pairCount} model pair(s)`]),
    ['missing-pairs', missingPairs, `${missingPairs} model pair(s) missing versus the previous week`],
    ['preference-only-without-cost', health.preferenceOnlyPairs,
      `${health.preferenceOnlyPairs} of ${health.pairCount} model pair(s)`],
  ];
  const gapIssues = gapCounts
    .filter(([, count]) => count > 0)
    .map(([category, count, evidence]) => ({
      kind: 'measurement-gap',
      category,
      description: MEASUREMENT_GAPS[category].description,
      count,
      evidence,
      impact: MEASUREMENT_GAPS[category].impact,
      tracking: null,
      state: 'open',
    }))
    .sort((left, right) => right.count - left.count || left.category.localeCompare(right.category));
  const all = [...openWorkflowIssues, ...gapIssues, ...resolvedWorkflowIssues];
  return {
    total: all.length,
    items: all.slice(0, FOCUS_SIZE),
  };
}

function classifyFailedJob(messages) {
  const text = (messages ?? []).filter(message => typeof message === 'string');
  for (const candidate of FAILURE_CATEGORIES) {
    if (text.some(message => candidate.pattern.test(message))) return candidate.category;
  }
  return 'unclassified';
}

function aggregateFailedJobs(failedJobs, runIds) {
  if (!Array.isArray(failedJobs)) {
    return { available: false, causes: [], byRun: {} };
  }
  const selected = failedJobs.filter(job => runIds.has(Number(job?.runId)));
  const descriptions = new Map(FAILURE_CATEGORIES.map(item => [item.category, item.description]));
  descriptions.set('unclassified', 'No failure annotation matched a known category.');
  const causes = new Map();
  const byRun = {};
  for (const job of selected) {
    const category = classifyFailedJob(job.messages);
    const runId = Number(job.runId);
    if (!causes.has(category)) causes.set(category, { jobCount: 0, runIds: new Set() });
    causes.get(category).jobCount += 1;
    causes.get(category).runIds.add(runId);
    byRun[runId] ??= {};
    byRun[runId][category] = (byRun[runId][category] ?? 0) + 1;
  }
  return {
    available: true,
    causes: [...causes.entries()]
      .map(([category, value]) => ({
        category,
        description: descriptions.get(category),
        jobCount: value.jobCount,
        runCount: value.runIds.size,
      }))
      .sort((left, right) => right.jobCount - left.jobCount || left.category.localeCompare(right.category)),
    byRun,
  };
}

function aggregateRuns(runs, startMs, endMs, failedJobs) {
  const selected = runs.filter(run => {
    const created = Date.parse(run.created_at);
    return Number.isFinite(created) && created >= startMs && created < endMs;
  });
  const completedDurations = selected
    .filter(run => typeof run.conclusion === 'string' && run.conclusion.length > 0)
    .map(run => [Date.parse(run.run_started_at ?? run.created_at), Date.parse(run.updated_at)])
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end >= start)
    .map(([start, end]) => end - start);
  const conclusions = {};
  for (const run of selected) {
    const key = run.conclusion ?? run.status ?? 'unknown';
    conclusions[key] = (conclusions[key] ?? 0) + 1;
  }
  const failures = aggregateFailedJobs(failedJobs, new Set(selected.map(run => Number(run.id))));
  const lastSeen = {};
  for (const run of selected) {
    const created = Date.parse(run.created_at);
    if (!Number.isFinite(created)) continue;
    for (const category of Object.keys(failures.byRun[Number(run.id)] ?? {})) {
      if (!(category in lastSeen) || created > lastSeen[category]) lastSeen[category] = created;
    }
  }
  return {
    count: selected.length,
    conclusions,
    averageDurationMs: round(mean(completedDurations), 1),
    failedJobsAvailable: failures.available,
    failureCauses: failures.causes.map(cause => ({
      ...cause,
      lastSeenAt: cause.category in lastSeen ? new Date(lastSeen[cause.category]).toISOString() : null,
    })),
    references: selected
      .filter(run => run.html_url)
      .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at))
      .slice(0, MAX_RUN_REFERENCES)
      .map(run => ({
        id: run.id,
        createdAt: run.created_at,
        conclusion: run.conclusion,
        headSha: run.head_sha ?? null,
        url: run.html_url,
        failedJobCauses: failures.byRun[Number(run.id)] ?? {},
      })),
  };
}

function buildReport({ dashboard, workflowRuns, windowEnd, failedJobs }) {
  const endMs = Date.parse(windowEnd);
  if (!Number.isFinite(endMs)) throw new Error(`Invalid --window-end value: ${windowEnd}`);
  const startMs = endMs - (7 * DAY_MS);
  const previousStartMs = startMs - (7 * DAY_MS);
  const entries = (dashboard.entries ?? []).filter(entry => entry.plugin !== 'agentic-workflows');
  const current = aggregateWindow(entries, startMs, endMs);
  const previous = aggregateWindow(entries, previousStartMs, startMs);
  const previousPairs = new Set(previous.byModelPair.map(modelPairKey));
  const currentPairs = new Set(current.byModelPair.map(modelPairKey));
  const pairIdentity = ({ plugin, skill, model, judge }) => ({ plugin, skill, model, judge });
  const runs = aggregateRuns(workflowRuns, startMs, endMs, failedJobs);
  const missing = previous.byModelPair.filter(row => !currentPairs.has(modelPairKey(row)))
    .map(pairIdentity);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    weekKey: isoWeekKey(new Date(endMs)),
    scope: {
      excludedPlugins: ['agentic-workflows'],
      workflowRuns: 'Shared pipeline counts cover all plugins; failed jobs cannot be assigned to the skill scope.',
    },
    metricContract: {
      observation:
        'One published plugin, skill, executor-model, and judge-model evaluation result in the reporting window.',
      differentiation:
        'A conclusive, sufficiently powered treatment win with p <= alpha, practical significance, and a passing activation contract.',
      preferenceLoss:
        'A conclusive, sufficiently powered reverse preference with p <= alpha, practical significance, and a passing activation contract. This is triage evidence, not an objective completion regression.',
      completionRegression:
        'An authoritative native objective completion regression retained from the evaluator. It overrides favorable preference evidence and cannot count as differentiation.',
      publishedResultReliability:
        'Conclusive retained evaluation results divided by retained evaluation results. Missing evaluation outputs are not represented in retained data.',
      expectedCoverage:
        'Unavailable: official retained data does not include a complete expected-target manifest for failed runs with no published output.',
      passRate: 'Treatment completion passes divided by trials with explicit paired pass evidence.',
      passRateLift:
        'Treatment pass rate minus baseline (control) pass rate over the same paired trials, as a fraction. Positive means tasks passed more often with the skill.',
      judgeBreakdown:
        'Differentiation depends on the judge model. byJudge reports each judge separately so judge population changes are not read as skill improvement.',
      skillRanking:
        'Use byModelPair: the dashboard aggregate and valueAssessment functions select the latest result per plugin, skill, executor model, and judge model in each window. Native outcomes from that same result override the dashboard preference label: completionRegressed=true gives completion-regression; targetActivationFailed=true gives activation-contract-failed; missing boolean outcome fields give insufficient with native-outcome-unverified unless a failure is already known. Most differentiated contains worth, tradeoff, and preference-only; least differentiated contains unproven, regression, and completion-regression. Sort by latest preference netWin, not completion pass rate. Insufficient evidence and activation-contract-failed are separate, never ranked as poor skills.',
      modelPairComparison:
        'comparison lists pair identities; look up their evidence in current.byModelPair and previous.byModelPair. Only comparison.matched pairs may have week-over-week trends. New and missing pairs are coverage changes, not improvement or regression. Matching model pairs does not control changes in skill revision, scenarios, graders, or infrastructure. Window-wide and byJudge totals remain descriptive diagnostics, not controlled trends.',
      resourceDeduplication:
        'Resource metrics remove judge views with the same plugin, skill, executor model, and stable evaluation execution ID. Legacy entries without an execution ID remain separate.',
      resourceOverhead:
        'Use byModelPair for skill-value and resource comparisons: latest paired baseline and treatment arms, with the dashboard costMultiplier sample and availability gates. Headline tokens use the existing tokens field (input plus output); never add cacheRead or cacheWrite. Cache telemetry is separate diagnostic detail. Overhead ratio is (treatment - baseline) / baseline. Window-wide resource means are historical diagnostics, not dashboard value assessments or like-for-like trends. Activation rate excludes scenarios where activation was not expected. Tokens are not billed cost.',
      aiCredits:
        'Unavailable: official evaluation CI does not emit authoritative AI Credits. Token telemetry is reported without estimating credits.',
      failureCauses:
        'Each failed job in a failed scheduled run is assigned one fixed category from its failure annotations, in a fixed priority order. Raw annotation text is not reported. A run can have several causes.',
      valueSummary:
        'Answers: of the model pairs with decidable evidence, how many show benefit? Denominator: decidedPairs (worth, tradeoff, preference-only, unproven, regression, completion-regression). insufficient and activation-contract-failed pairs are excluded from the denominator and reported in measurementHealth.',
      measurementHealth:
        'Answers: of the results we retained, how many were measurable? Denominator: retainedResults for conclusiveRate; pairCount for insufficientPairsByReason. Nonconclusive means preference evidence is missing or not marked conclusive; it can reflect incomplete or invalid comparison evidence. Underpowered is separate: underpoweredConclusiveResults is a subset of conclusiveResults. A changed conclusiveRate is a measurement change, not a skill-value change.',
      insufficientReason:
        'Why an insufficient pair is insufficient: native-outcome-unverified comes first when completionRegressed or targetActivationFailed is not a boolean; otherwise use the dashboard valueAssessment branch order: activation-unverified, no-preference-evidence, measurement-incomplete, too-few-trials. Exactly one reason per insufficient pair.',
      skillFocus:
        'Per-skill rollup of byModelPair, using only the selected latest result for each pair. skills contains every skill for plugin tables; doingWell and needsAttention contain at most 10 ranked entries each. completionRegressionResults counts selected latest results with completion-regression, not all historical results in the window. doingWell requires a favorable pair and no completion regression, regression, or activation-contract-failed pair; rank by favorablePairs, best netWin, then pValue and name. needsAttention uses completion-regression > regression > activation-contract-failed, then affected count and name. Unproven and insufficient skills are separate totals and are not poor performers. Use supplied nextStep and pair evidence; labels are triage signals, not verified author defects.',
      statusTransitions:
        'For comparison.matched pairs only: previous status to current status. Categories in priority order: new-regression, lost-benefit, gained-benefit, resolved-regression, other-change, still-insufficient, unchanged. Favorable means worth, tradeoff, or preference-only. new-regression and resolved-regression treat regression and completion-regression as regressions. revisionChanged is true when the skill commit differs, null when unknown; a transition with a changed revision can come from skill, scenario, or grader changes.',
      infrastructureIssues:
        'At most 10 items: open workflow failure causes by failed-job count, then measurement gaps by count, then resolved causes. tracking is a fixed link maintained in code, or null when no owner is tracked. state is open, resolved (every occurrence predates the tracking fix merge), or recurred-after-fix. Never invent a tracking link.',
    },
    workflowRuns: runs,
    current,
    previous,
    comparison: {
      matched: current.byModelPair.filter(row => previousPairs.has(modelPairKey(row)))
        .map(pairIdentity),
      added: current.byModelPair.filter(row => !previousPairs.has(modelPairKey(row)))
        .map(pairIdentity),
      missing,
      statusTransitions: statusTransitions(current.byModelPair, previous.byModelPair),
    },
    infrastructureIssues: infrastructureIssues(runs, current, missing.length),
    aiCredits: {
      available: false,
      value: null,
      reason:
        'Official evaluation CI publishes token usage but not the normalized AI Credits value or a versioned pricing record.',
    },
  };
}

function isoWeek(date) {
  const current = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = current.getUTCDay() || 7;
  current.setUTCDate(current.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(current.getUTCFullYear(), 0, 1));
  return String(Math.ceil((((current - yearStart) / DAY_MS) + 1) / 7)).padStart(2, '0');
}

function isoWeekKey(date) {
  const current = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = current.getUTCDay() || 7;
  current.setUTCDate(current.getUTCDate() + 4 - day);
  return `${current.getUTCFullYear()}-W${isoWeek(date)}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const required = ['dashboard-file', 'runs-file', 'window-end', 'output'];
  for (const key of required) {
    if (!args[key]) throw new Error(`Missing required argument --${key}`);
  }

  const report = buildReport({
    dashboard: readJson(args['dashboard-file']),
    workflowRuns: flattenWorkflowRuns(readJson(args['runs-file'])),
    windowEnd: args['window-end'],
    failedJobs: args['failed-jobs-file'] ? readJsonLines(args['failed-jobs-file']) : undefined,
  });
  fs.mkdirSync(path.dirname(args.output), { recursive: true });
  fs.writeFileSync(args.output, `${JSON.stringify(report, null, 2)}\n`);
}

if (require.main === module) {
  main();
}

module.exports = {
  aggregateRuns,
  aggregateSkill,
  aggregateWindow,
  buildReport,
  classify,
  classifyFailedJob,
  flattenWorkflowRuns,
  insufficientReason,
  isDifferentiated,
  isPreferenceLoss,
  isoWeek,
  isoWeekKey,
  statusTransitions,
  transitionCategory,
};
