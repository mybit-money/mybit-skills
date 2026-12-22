const priority = ['security', 'correctness', 'spec'];
export function ordered(roles) {
  const rest = new Set(roles);
  return [...priority.filter(role => rest.delete(role)), ...rest];
}

export function selection({ applicable, previous, changed = [], findings = [], contract,
  authorization, ui, requested = [], object, round }) {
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
      for (const role of row.directions) add(role, 'required:' + (row.id ?? row.key ?? 'unknown'));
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
  return { object, round, queue, decisions };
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

// Pure dispatcher. The coordinator persists the input after each transition.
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
  } else {
    if (!active('prevalidate')) offer('validate');
    if (parallel) offer('prepare');
    if (!active('prevalidate') && done.includes('validate') && (!parallel || done.includes('prepare'))) {
      if (late) offer('revalidate:' + revision);
      else if (reviewedRevision !== revision) offer('assemble:' + revision);
      else if (!running.length) return { status: 'READY', jobs };
    }
  }
  return { status: jobs.length ? 'START' : 'WAIT', jobs };
}
