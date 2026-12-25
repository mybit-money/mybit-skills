// Only the coordinator talks to bb. A checkpoint keeps routing separate from historical refs.
const perGroup = ['worker', 'reviewer'];
const roles = [...perGroup, 'validator', 'spec', 'correctness', 'security', 'performance',
  'standards', 'lean', 'tests', 'ui'];
const fields = ['provider', 'model', 'reasoning'];
const id = value => typeof value === 'string' && /^thr_[a-zA-Z0-9_-]+$/.test(value);
const valid = row => fields.every(k => typeof row?.[k] === 'string' && row[k].trim());
const scope = ({ group, round, planVersion, stage }) => ({ group, round, planVersion, stage });
const matches = (a, b) => a.group === b.group && a.round === b.round && a.planVersion === b.planVersion;

export function checkThreads(run, point) {
  const state = point.threads;
  if (!state) return; // Checkpoints written before thread routing.
  if (state.run !== run || !matches(state, point) || state.stage !== point.stage || !Array.isArray(state.retired) ||
      !state.active || Array.isArray(state.active) || typeof state.active !== 'object')
    throw Error('Wrong thread scope');
  const ids = [...state.retired];
  for (const [role, row] of Object.entries(state.active)) {
    if (!roles.includes(role) || !valid(row) || (role === 'worker' && point.mode === 'review'))
      throw Error('Invalid thread assignment');
    if (row.thread !== undefined) ids.push(row.thread);
  }
  if (!ids.every(id) || new Set(ids).size !== ids.length) throw Error('Reused or invalid thread');
}

// Keep the last global round during implementation. Only a new review increments it.
export function advanceThreads(run, previous, point) {
  const next = { run, ...scope(point), active: {}, retired: [] };
  if (!previous) return next;
  if (previous.run !== run || point.group < previous.group || point.round < previous.round ||
      (point.group === previous.group && point.round === previous.round && point.planVersion < previous.planVersion))
    throw Error('Stale thread scope');
  const sameGroup = previous.group === point.group;
  if (!sameGroup && (previous.stage !== 'next' || point.stage !== 'implementation' ||
      point.group !== previous.group + 1 || point.round !== previous.round || point.planVersion !== 0 ||
      point.fixRounds !== 0 || !['auto', 'pause'].includes(point.mode)))
    throw Error('Expected next group after confirmed transition');
  next.retired = [...previous.retired];
  for (const [role, row] of Object.entries(previous.active)) {
    if (!row.thread && (!matches(previous, point) || previous.stage !== point.stage)) throw Error('Unconfirmed spawn');
    if (sameGroup && (perGroup.includes(role) || matches(previous, point))) next.active[role] = row;
    else next.retired.push(row.thread);
  }
  return next;
}

// A reserved slot without an id means spawn may have succeeded before interruption.
// Never infer a live assignment from the last role mentioned in a report.
export function route(point, request) {
  const { op, role, thread } = request;
  const { active, retired } = point.threads;
  const workerStage = ['implementation', 'fix', 'debt'].includes(point.stage);
  const reviewStage = point.stage === 'review' || (point.stage === 'publication' && role === 'reviewer');
  if (!matches(point, request) || !roles.includes(role) ||
      (role === 'worker' ? point.mode === 'review' || !workerStage : !point.round || !reviewStage))
    throw Error('Wrong assignment scope');
  const row = active[role];
  if (op === 'verify') {
    if (!id(thread) || row?.thread !== thread) throw Error('Unexpected result thread');
    return 'MATCH';
  }
  if (op === 'bind') {
    if (!row || row.thread || !id(thread) || retired.includes(thread) ||
        Object.values(active).some(x => x.thread === thread)) throw Error('Unexpected spawn id');
    row.thread = thread;
    return 'BOUND';
  }
  if (op !== 'route' || thread !== undefined || !valid(request)) throw Error('Invalid routing request');
  if (row && !row.thread) return 'VERIFY';
  if (row && fields.every(k => row[k] === request[k])) return 'TELL';
  if (row) retired.push(row.thread);
  active[role] = Object.fromEntries(fields.map(k => [k, request[k]]));
  return 'SPAWN';
}
