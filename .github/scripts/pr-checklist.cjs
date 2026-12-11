const MARKER = '<!-- pr-action-checklist -->';
const BOT = 'github-actions[bot]';
const CHECKLIST_JOB_PREFIX = 'PR checklist / ';

function inScope(files) {
  return files.some(file => [file.filename, file.previous_filename].some(path =>
    /^(?:plugins\/[^/]+\/skills|tests\/[^/]+\/[^/]+)\//.test(path ?? '')));
}

function pullRequestArgs(repo, number) {
  return { ...repo, pull_number: number, headers: { accept: 'application/vnd.github.full+json' } };
}

async function resolvePullRequests({ github, context }) {
  const { payload, eventName, repo } = context;
  if (eventName === 'issue_comment') {
    if (!payload.issue.pull_request || payload.comment.body.trim() !== '/checklist' ||
        payload.comment.user.type === 'Bot') return [];
    const { data: pr } = await github.rest.pulls.get(pullRequestArgs(repo, payload.issue.number));
    const author = payload.comment.user.login === pr.user.login;
    let collaborator = ['OWNER', 'COLLABORATOR'].includes(payload.comment.author_association);
    if (!author && !collaborator && payload.comment.author_association === 'MEMBER') {
      const { data } = await github.rest.repos.getCollaboratorPermissionLevel({
        ...repo, username: payload.comment.user.login,
      });
      // Public-repository read access does not establish collaborator privileges.
      collaborator = ['write', 'maintain', 'admin'].includes(data.permission);
    }
    return pr.state === 'open' && (author || collaborator) ? [pr.number] : [];
  }
  if (eventName === 'workflow_run') {
    const run = payload.workflow_run;
    const owner = run?.head_repository?.full_name?.match(/^([^/]+)\/[^/]+$/)?.[1];
    if (run?.event !== 'pull_request' || !owner || !run.head_branch || !run.head_sha) return [];
    const prs = await github.paginate(github.rest.pulls.list, {
      ...repo, state: 'open', head: `${owner}:${run.head_branch}`, per_page: 100,
    });
    return prs.filter(pr => pr.head.sha === run.head_sha).map(pr => pr.number);
  }
  if (eventName !== 'schedule') return [];
  const prs = await github.paginate(github.rest.pulls.list, { ...repo, state: 'open', per_page: 100 });
  return prs.map(pr => pr.number);
}

function groupPullRequests(numbers) {
  const groups = new Map();
  for (const number of numbers) {
    const key = number % 256;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(number);
  }
  return [...groups].map(([key, prs]) => ({ key, prs }));
}

function actionsRunId(url) {
  return url?.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/(\d+)(?:\/|$)/)?.[1];
}

function taskItems(bodyHtml) {
  if (typeof bodyHtml !== 'string') throw new Error('GitHub did not return the rendered PR description (body_html).');
  const decode = text => text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, entity => {
    const value = entity.slice(1, -1);
    if (value[0] === '#') {
      const codePoint = value[1]?.toLowerCase() === 'x'
        ? Number.parseInt(value.slice(2), 16) : Number.parseInt(value.slice(1), 10);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint) : entity;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[value.toLowerCase()] ?? entity;
  });
  const tasks = [];
  const pattern = /<li\b[^>]*class="[^"]*\btask-list-item\b[^"]*"[^>]*>([\s\S]*?)(?=<(?:ul|ol)\b|<\/li>)/gi;
  for (const match of bodyHtml.matchAll(pattern)) {
    const checkbox = match[1].match(/<input\b(?=[^>]*\btype="checkbox")[^>]*>/i)?.[0];
    if (!checkbox) continue;
    const text = decode(match[1].replace(/<input\b[^>]*>/i, '').replace(/<[^>]*>/g, '')).trim();
    tasks.push({ checked: /\bchecked(?:\s|=|\/|>)/i.test(checkbox), text });
  }
  return tasks;
}

function renderChecklist({ pr, checks, suites = [], statuses, review, unresolved, runWorkflows = new Map(), runStartedAt = new Map() }) {
  const escape = value => String(value).replace(/[\r\n]/g, ' ').replace(/&/g, '&amp;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\\/g, '&#92;')
    .replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/\*/g, '&#42;')
    .replace(/_/g, '&#95;').replace(/`/g, '&#96;').replace(/@/g, '&#64;');
  const lines = [MARKER, '## PR action checklist', '',
    `Status for commit \`${pr.head.sha}\`. This is a progress summary, not a merge authorization.`, ''];
  const item = (done, text) => lines.push(`- [${done ? 'x' : ' '}] ${text}`);
  item(!pr.draft, 'Author: mark the PR ready for review.');
  item(pr.mergeable === true, pr.mergeable === false
    ? 'Author: resolve merge conflicts.'
    : pr.mergeable === null ? 'Mergeability is still being computed; refresh this checklist.'
      : 'No merge conflicts reported.');
  const tasks = taskItems(pr.body_html ?? (pr.body ? undefined : ''));
  const pending = tasks.filter(task => !task.checked).length;
  if (tasks.length) {
    lines.push('', '### PR description checklist', '',
      `${pending} unchecked of ${tasks.length}; update applicable items in the [PR description](${pr.html_url}) and mark inapplicable items there.`, '');
    let remaining = 16000;
    let omitted = 0;
    for (const task of tasks) {
      const line = `- [${task.checked ? 'x' : ' '}] ${escape(task.text)}`;
      if (line.length + 1 > remaining) { omitted++; continue; }
      lines.push(line);
      remaining -= line.length + 1;
    }
    if (omitted) lines.push(`${omitted} task(s) omitted; see the [PR description](${pr.html_url}).`);
  }

  lines.push('', '### Validation (current commit)', '');
  const latestStatuses = new Map();
  for (const status of statuses) {
    if (!latestStatuses.has(status.context) || latestStatuses.get(status.context).id < status.id) {
      latestStatuses.set(status.context, status);
    }
  }
  const evaluation = latestStatuses.get('evaluation-status');
  const evaluationRun = actionsRunId(evaluation?.target_url);
  const evaluationWorkflow = evaluationRun && runWorkflows.get(evaluationRun);
  const evaluationStartedAt = evaluationRun && runStartedAt.get(evaluationRun);
  const latest = new Map();
  for (const check of checks) {
    if (check.app?.slug === 'github-actions' && check.name.startsWith(CHECKLIST_JOB_PREFIX)) continue;
    const checkRun = actionsRunId(check.details_url);
    // Only hide failures from an older run of the same workflow that posted evaluation-status.
    if (check.app?.slug === 'github-actions' && check.name.startsWith('evaluate / ') &&
        evaluationWorkflow && checkRun && checkRun !== evaluationRun &&
        runWorkflows.get(checkRun) === evaluationWorkflow &&
        evaluationStartedAt && runStartedAt.get(checkRun) &&
        Date.parse(runStartedAt.get(checkRun)) < Date.parse(evaluationStartedAt) &&
        check.status === 'completed' && check.completed_at && evaluation.created_at &&
        Date.parse(check.completed_at) <= Date.parse(evaluation.created_at)) continue;
    // Collapse only reruns of the same suite, run, and workflow; without any identity, keep every check visible.
    const identity = [check.check_suite?.id, checkRun, checkRun && runWorkflows.get(checkRun)];
    const key = identity.some(part => part != null)
      ? JSON.stringify([check.app?.id, ...identity, check.name])
      : `check:${check.id}`;
    if (!latest.has(key) || latest.get(key).id < check.id) latest.set(key, check);
  }
  const validation = [];
  for (const status of [...latestStatuses.values()].sort((a, b) => a.context.localeCompare(b.context))) {
    validation.push(`- [${status.state === 'success' ? 'x' : ' '}] ${escape(status.context)}: ${escape(status.state)}. See the [Checks tab](${pr.html_url}/checks).`);
  }
  for (const check of [...latest.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const passed = check.status === 'completed' && ['success', 'neutral', 'skipped'].includes(check.conclusion);
    const state = check.status === 'completed' ? check.conclusion : check.status;
    const runId = check.app?.slug === 'github-actions' && actionsRunId(check.details_url);
    const target = runId ? pr.html_url.replace(/\/pull\/\d+$/, `/actions/runs/${runId}`) : `${pr.html_url}/checks`;
    validation.push(`- [${passed ? 'x' : ' '}] ${escape(check.name)}: ${escape(state)}. See the [${runId ? 'workflow run' : 'Checks tab'}](${target}).`);
  }
  for (const suite of suites.filter(item => item.status === 'completed' && item.conclusion &&
    !['success', 'neutral', 'skipped'].includes(item.conclusion) && item.latest_check_runs_count === 0)) {
    validation.push(`- [ ] ${escape(suite.app?.name ?? 'Unknown')} check suite ${suite.id}: ${escape(suite.conclusion)}. See the [Checks tab](${pr.html_url}/checks).`);
  }
  let remaining = 32000;
  let omitted = 0;
  for (const line of validation) {
    if (line.length + 1 > remaining) { omitted++; continue; }
    lines.push(line);
    remaining -= line.length + 1;
  }
  if (omitted) item(false, `${omitted} validation result(s) omitted; inspect the [Checks tab](${pr.html_url}/checks).`);
  if (!latest.size && !latestStatuses.size) item(false, 'Wait for validation checks to report on this commit.');
  const isFork = Boolean(pr.head.repo && pr.base.repo && pr.head.repo.full_name !== pr.base.repo.full_name);
  if (!latestStatuses.has('evaluation-status') && !isFork) item(false, 'Wait for evaluation-status to report whether skill evaluation is required.');
  if (isFork && evaluation?.state !== 'success') {
    lines.push('', 'Skill evaluation: a maintainer must review and promote this fork change to a trusted repository branch before running `/evaluate`. Secret-backed evaluation is disabled for fork PRs.');
  } else if (!isFork && evaluation && evaluation.state !== 'success') {
    lines.push('', `Skill evaluation: a maintainer can submit a review containing \`/evaluate\`, or comment \`/evaluate ${pr.head.sha}\`. If evaluation is already running, wait for its result.`);
  }
  lines.push('', '### Review', '');
  item(review === 'APPROVED', review === 'CHANGES_REQUESTED'
    ? 'Author: address the requested review changes and request another review.'
    : review === 'APPROVED' ? 'Required review approval recorded.' : 'Maintainer: review and approve the PR where required.');
  item(unresolved === 0, `Address and resolve review conversations (${unresolved} unresolved).`);
  lines.push('', 'The PR author or a repository collaborator can comment `/checklist` to refresh this comment. Organization members need write access.',
    'All open skill PRs are also included in a scheduled reconciliation that starts every 30 minutes.',
    'GitHub can replace a pending refresh when a newer run starts.',
    'Only checks reported by GitHub are listed; skipped/neutral checks are marked complete, not passed. Branch protection remains authoritative.');
  return lines.join('\n');
}

async function updateChecklist({ github, context, core, number }) {
  const repo = context.repo;
  const { data: pr } = await github.rest.pulls.get(pullRequestArgs(repo, number));
  if (pr.state !== 'open') return;
  const files = await github.paginate(github.rest.pulls.listFiles, { ...repo, pull_number: number, per_page: 100 });
  if (!inScope(files)) {
    const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: number, per_page: 100 });
    const existing = comments.find(comment => comment.user.login === BOT && comment.body?.startsWith(MARKER));
    if (!existing) return;
    const { data: current } = await github.rest.pulls.get({ ...repo, pull_number: number });
    if (current.state !== 'open' || current.head.sha !== pr.head.sha || current.base.sha !== pr.base.sha) {
      core.info('PR changed while collecting checklist data; leaving the next scheduled or manual refresh to update it.');
      return;
    }
    const body = `${MARKER}\n## PR action checklist\n\nThis PR no longer changes skill or skill-test files; the checklist is out of scope.`;
    if (existing.body !== body) await github.rest.issues.updateComment({ ...repo, comment_id: existing.id, body });
    return;
  }

  const [checks, suites, statuses, comments] = await Promise.all([
    github.paginate(github.rest.checks.listForRef, { ...repo, ref: pr.head.sha, per_page: 100 }),
    github.paginate(github.rest.checks.listSuitesForRef, { ...repo, ref: pr.head.sha, per_page: 100 }),
    github.paginate(github.rest.repos.listCommitStatusesForRef, { ...repo, ref: pr.head.sha, per_page: 100 }),
    github.paginate(github.rest.issues.listComments, { ...repo, issue_number: number, per_page: 100 }),
  ]);
  let cursor = null;
  let review;
  let unresolved = 0;
  do {
    const data = await github.graphql(`query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) {
          reviewDecision
          reviewThreads(first: 100, after: $cursor) {
            nodes { isResolved }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }`, { ...repo, number, cursor });
    const result = data.repository.pullRequest;
    review = result.reviewDecision;
    unresolved += result.reviewThreads.nodes.filter(thread => !thread.isResolved).length;
    cursor = result.reviewThreads.pageInfo.hasNextPage ? result.reviewThreads.pageInfo.endCursor : null;
  } while (cursor);

  const evaluationStatuses = statuses.filter(status => status.context === 'evaluation-status');
  const statusRunIds = new Set(evaluationStatuses.map(status => actionsRunId(status.target_url)).filter(Boolean));
  const runIds = new Set([...statusRunIds, ...checks
    .filter(check => check.app?.slug === 'github-actions' && check.name.startsWith('evaluate / '))
    .map(check => actionsRunId(check.details_url))].filter(Boolean));
  const runWorkflows = new Map();
  const runStartedAt = new Map();
  const validationChecks = [...checks];
  for (const runId of runIds) {
    try {
      const { data: run } = await github.rest.actions.getWorkflowRun({ ...repo, run_id: Number(runId) });
      runWorkflows.set(runId, run.workflow_id);
      // Unlike created_at, run_started_at advances when a workflow is rerun.
      if (run.run_started_at) runStartedAt.set(runId, run.run_started_at);
      if (run.path === '.github/workflows/evaluation.yml' && run.head_sha && run.head_sha !== pr.head.sha) {
        // Comment-triggered evaluations post statuses on the PR SHA, but their jobs use the default-branch SHA.
        const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
          ...repo, run_id: Number(runId), filter: 'latest', per_page: 100,
        });
        for (const job of jobs.filter(item => item.name.startsWith('evaluate / '))) {
          validationChecks.push({
            id: job.id,
            name: job.name,
            app: { slug: 'github-actions' },
            details_url: `https://github.com/${repo.owner}/${repo.repo}/actions/runs/${runId}/job/${job.id}`,
            status: job.status,
            conclusion: job.conclusion,
            started_at: job.started_at,
            completed_at: job.completed_at,
          });
        }
      }
    } catch (error) {
      core.warning(`Could not load workflow run ${runId}; keeping its checks visible: ${error.message}`);
      if (statusRunIds.has(runId)) {
        validationChecks.push({
          id: Number(runId),
          name: `evaluate / run ${runId} details unavailable`,
          app: { slug: 'github-actions' },
          status: 'queued',
        });
      }
    }
  }

  const { data: current } = await github.rest.pulls.get(pullRequestArgs(repo, number));
  if (current.state !== 'open' || current.head.sha !== pr.head.sha || current.base.sha !== pr.base.sha) {
    core.info('PR changed while collecting checklist data; leaving the next scheduled or manual refresh to update it.');
    return;
  }
  const body = renderChecklist({ pr: current, checks: validationChecks, suites, statuses, review, unresolved, runWorkflows, runStartedAt });
  const existing = comments.find(comment => comment.user.login === BOT && comment.body?.startsWith(MARKER));
  if (existing) {
    if (existing.body !== body) await github.rest.issues.updateComment({ ...repo, comment_id: existing.id, body });
  } else {
    await github.rest.issues.createComment({ ...repo, issue_number: number, body });
  }
}

async function updateChecklists({ github, context, core, numbers }) {
  const failed = [];
  for (const number of numbers) {
    try {
      await updateChecklist({ github, context, core, number });
    } catch (error) {
      core.error(`PR #${number}: ${error.stack || error.message}`);
      failed.push(number);
    }
  }
  if (failed.length) core.setFailed(`Checklist updates failed for PRs: ${failed.join(', ')}`);
}

module.exports = { MARKER, resolvePullRequests, groupPullRequests, renderChecklist, updateChecklist, updateChecklists };
