const priority = ['security', 'correctness', 'spec'];
export function ordered(roles) {
  const rest = new Set(roles);
  return [...priority.filter(role => rest.delete(role)), ...rest];
}

export function selection({ applicable, previous, changed = [], findings = [], contract,
  authorization, ui, requested = [], object, round, planVersion = 0 }) {
  const reasons = new Map();
  function add(role, why) {
    if (!reasons.has(role)) reasons.set(role, new Set());
    reasons.get(role).add(why);
  }
  const full = [];
  if (!previous) full.push('initial');
  else {
    if (previous.baseChanged !== false) full.push('base-change-or-unknown');
    if (previous.ancestor !== true) full.push('unverified-ancestor');
    if (previous.reliable !== true) full.push('unreliable');
  }
  for (const role of applicable) for (const cause of full) add(role, cause);
  for (const role of changed) add(role, 'changed');
  for (const row of findings) {
    if (row.open && row.disposition === 'required' && !row.duplicate && !row.duplicateOf)
      for (const role of row.directions) add(role, 'required:' + (row.id || row.previousId || row.key || 'unknown'));
  }
  if (contract) add('spec', 'contract');
  if (authorization) add('security', 'authorization');
  if (ui) add('ui', 'ui');
  for (const role of requested) add(role, 'requested');
  const queue = ordered(full.length ? [...applicable, ...requested] : reasons.keys());
  const decisions = [...new Set([...applicable, ...reasons.keys(), ...priority, 'tests', 'ui',
    'performance', 'standards', 'lean'])].map(role => ({
    role, selected: queue.includes(role),
    trigger_reason: queue.includes(role) ? [...reasons.get(role)] :
      [applicable.includes(role) ? 'unaffected' : 'inapplicable'],
  }));
  return { object, round, planVersion, queue, decisions };
}

export function modes(config = {}, overrides = {}) {
  const flags = { parallel_reviewer: false, early_validator: false };
  for (const source of [config.experiments === undefined ? {} : config.experiments, overrides]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw Error('Invalid experiments');
    for (const [key, value] of Object.entries(source)) {
      if (!Object.hasOwn(flags, key) || typeof value !== 'boolean') throw Error('Invalid flag: ' + key);
      flags[key] = value;
    }
  }
  return flags;
}

// Pure dispatcher. Only advance() changes the state on completion.
export function dispatch({ queue, limit, experiments, versions, current, running = [], done = [], reports = [], substantive = [],
  blocked = [], revision = 0, reviewedRevision = -1, late = false }) {
  if (!Number.isSafeInteger(limit) || limit < 1 || !queue.length) throw Error('Invalid schedule');
  const flags = modes({}, experiments);
  if (versions !== undefined && (!current || Object.keys(versions).length !== Object.keys(current).length ||
      Object.entries(versions).some(([object, sha]) => !sha || sha !== current[object])))
    return { status: 'REPLAN', jobs: [] };
  const parallel = flags.parallel_reviewer && limit > 1;
  const jobs = [];
  const active = name => running.includes(name) || jobs.includes(name);
  function offer(name) {
    if (!active(name) && !done.includes(name) && running.length + jobs.length < limit) jobs.push(name);
  }
  if (blocked.length) return { status: 'BLOCKED', jobs };
  const pending = ordered(queue).filter(role => !reports.includes(role));
  if (pending.length) {
    if (limit > 1 && flags.early_validator && new Set(reports.filter(role => queue.includes(role))).size >= 2 &&
        reports.some(role => queue.includes(role) && substantive.includes(role)) &&
        running.some(role => pending.includes(role))) offer('prevalidate');
    pending.forEach(offer);
  } else if (!active('prevalidate')) {
    offer('validate');
    if (parallel) offer('prepare');
    if (done.includes('validate') && (!parallel || done.includes('prepare'))) {
      if (late) offer('revalidate:' + revision);
      else if (reviewedRevision !== revision) offer('assemble:' + revision);
      else if (!running.length) return { status: 'READY', jobs };
    }
  }
  return { status: jobs.length ? 'START' : 'WAIT', jobs };
}

function initialState({ queue, limit, experiments, versions, round = 1, planVersion = 0,
  running = [], done = [], reports = [], substantive = [], blocked = [],
  revision = 0, reviewedRevision = -1, late = false }) {
  return { queue: ordered(queue), limit, experiments, versions, round, planVersion,
    running, done, reports, substantive, blocked, revision, reviewedRevision, late };
}

const reviewerJob = job => job === 'prepare' || job.startsWith('assemble:');

function complete(state, { round, planVersion, job, status, candidates = false }) {
  if (state.round !== round || state.planVersion !== planVersion) return;
  // The publication gate can return a new candidate after the assembly was accepted.
  const publishing = job === 'publish:' + state.revision && state.reviewedRevision === state.revision;
  if (!publishing && !state.running.includes(job)) return;
  if (!['DONE', 'BLOCKED'].includes(status) || typeof candidates !== 'boolean') throw Error('Invalid result');
  state.running = state.running.filter(name => name !== job);
  if (status === 'BLOCKED') {
    state.blocked.push(job);
    return;
  }
  if (publishing) {
    if (candidates) state.late = true;
    return;
  }
  if (state.queue.includes(job)) {
    state.reports.push(job);
    if (candidates) state.substantive.push(job);
    return;
  }
  state.done.push(job);
  if (reviewerJob(job)) {
    if (candidates) state.late = true;
    else if (job !== 'prepare') state.reviewedRevision = state.revision;
  } else if (job.startsWith('revalidate:')) {
    state.revision++;
    state.late = false;
  }
}

// Returned jobs already occupy slots. Replaying a checkpoint never schedules them twice.
export function advance(input) {
  const state = structuredClone(input.state ?? initialState(input));
  if (!Number.isSafeInteger(state.round) || state.round < 1 || ![0, 1].includes(state.planVersion))
    throw Error('Invalid round or plan version');
  if (input.event) complete(state, input.event);
  const result = dispatch({ ...state, current: input.current });
  if (result.status === 'REPLAN') {
    if (state.planVersion) return { status: 'BLOCKED', jobs: [], state };
    return { ...result, nextPlanVersion: 1, state };
  }
  const checkJob = state.done.some(reviewerJob) ? null : result.jobs.find(reviewerJob) ?? null;
  state.running.push(...result.jobs);
  return { ...result, checkJob, state };
}
