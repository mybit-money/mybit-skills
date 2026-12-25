const reasons = ['fix_limit', 'permission', 'registry', 'publication', 'ci', 'owner_decision',
  'manual', 'provider_policy', 'provider_error', 'technical', 'interrupted', 'unknown'];
const sources = ['owner', 'bb', 'agent', 'external', 'unknown'];
const time = value => Number.isSafeInteger(value) && value >= 0;
const failed = row => ['failed', 'interrupted'].includes(row.status);

// Only keep the initiator of an accepted request and the error on a failed turn.
// Neither the prompt nor the provider's error text belongs in metrics.
export function lifecycle() {
  const requests = new Map(), starts = new Map(), errors = new Map();
  return ({ type, scope, data }, row) => {
    const turn = scope?.turnId;
    if (!data) return;
    if (type === 'client/turn/requested' && data.requestId) {
      const resumedBy = data.senderThreadId ? 'agent' :
        data.initiator === 'system' ? 'bb' : data.initiator === 'user' ? 'owner' : 'unknown';
      requests.set(data.requestId, { resumedBy, retry: !!data.retryOfRequestId });
    }
    if (type === 'turn/started') starts.set(turn, row);
    if (type === 'turn/input/accepted') {
      const start = starts.get(turn);
      if (start && !start.resumedBy) Object.assign(start, requests.get(data.clientRequestId));
    }
    if (type === 'provider/error' && data.willRetry !== true) {
      const code = data.errorInfo?.providerCode === 'cyberPolicy' ? 'cyberPolicy' : null;
      const policy = code || data.errorInfo?.category === 'policy';
      errors.set(turn, { reason: policy ? 'provider_policy' : 'provider_error', code });
    }
    if (type === 'turn/completed') {
      if (failed(row)) row.failure = errors.get(turn) ?? {
        reason: row.status === 'interrupted' ? 'interrupted' : 'unknown', code: null };
      starts.delete(turn);
      errors.delete(turn);
    }
  };
}

export function taskScope({ group, selected }) {
  if ((group !== undefined && (!time(group) || !group)) || (selected !== undefined &&
      (!Array.isArray(selected) || selected.some(id => typeof id !== 'string' || !/^\d+(?:\.\d+)*$/.test(id)))))
    throw Error('Invalid metric scope');
  return { group, selected };
}

// A repeat of the same checkpoint is harmless. Ordinary notifications never clear a blocker.
export function transition(input, records, append, roles, at) {
  const { stop, resumedBy, finished, ownerIntervention } = input;
  if (!stop && !resumedBy && !finished && !ownerIntervention) return;
  const last = records.findLast(r => ['stop', 'resume', 'finish'].includes(r.type));
  if (input.replay || (finished && finished !== true) || (ownerIntervention && ownerIntervention !== true) ||
      (stop && (resumedBy || finished)) || (resumedBy && !sources.includes(resumedBy)) ||
      (last?.type === 'finish' && (!finished || stop)) || (finished && last?.type === 'stop' && !resumedBy))
    throw Error('Invalid interruption transition');
  if (last?.type === 'finish') return;
  if (stop) {
    const { reason, severity, role = 'coordinator', round, planVersion = 0 } = stop;
    if (!reasons.includes(reason) || !roles.includes(role) || !time(round) || !time(planVersion) ||
        (severity !== undefined && !['P0', 'P1', 'P2', 'P3'].includes(severity)))
      throw Error('Invalid stop');
    const scope = taskScope(stop);
    if (last?.type !== 'stop') append({ type: 'stop', at, reason, severity, role, round, planVersion, ...scope });
  }
  if (resumedBy && last?.type === 'stop') append({ type: 'resume', at, resumedBy });
  if (ownerIntervention === true && !records.some(r => r.type === 'intervention')) append({ type: 'intervention', at });
  if (finished === true) append({ type: 'finish', at, incomplete: input.incomplete === true });
}

function coordinator(events, run, end) {
  const active = new Map(), rows = [];
  for (const e of events) {
    if (!time(e.at) || e.at > end || !e.turn) continue;
    if (e.type === 'turn/started') active.set(e.turn, { role: 'coordinator', start: Math.max(run, e.at),
      end, resumedBy: e.resumedBy, retry: e.retry });
    if (e.type !== 'turn/completed') continue;
    const row = active.get(e.turn);
    active.delete(e.turn);
    if (e.at < run) continue;
    if (!row || row.start > e.at) return null;
    rows.push({ ...row, end: e.at, status: e.status, failure: e.failure });
  }
  // The coordinator normally invokes report from the last, still running turn.
  if (active.size > 1 || (active.size && rows.at(-1)?.end > active.values().next().value.start)) return null;
  return [...rows, ...active.values()];
}

function context({ role, group, round, planVersion, selected, severity }) {
  return { role, group, round, planVersion, selected, severity };
}

export function interruptions(records, run, end, loadParent, incomplete = false) {
  const children = new Map(), missing = new Set(), episodes = [];
  records = records.filter(r => r.run === undefined || r.run === run);
  let open;
  for (const r of records) {
    const key = [r.thread, r.role, r.stage, r.round, r.planVersion ?? 0].join('/');
    if (r.type === 'missing') missing.add(r.expectedTurn ? r.thread + '/' + r.expectedTurn : key);
    if (r.type === 'turn' || !r.type) {
      children.set(r.thread + '/' + r.turn, r);
      missing.delete(key);
      missing.delete(r.thread + '/' + r.turn);
    }
    if (r.type === 'stop') {
      open = { ...context(r), reason: r.reason, start: r.at, end: null, resumedBy: null, idleMs: null };
      episodes.push(open);
    }
    if (r.type === 'resume' && open) {
      Object.assign(open, { end: r.at, resumedBy: r.resumedBy, idleMs: 0 });
      open = null;
    }
  }
  let parent;
  try { parent = coordinator(loadParent(), run, end); } catch { /* Missing bb history is not a verdict. */ }
  const rows = [...(parent ?? []), ...children.values()].filter(r => r.start <= end && r.end >= run)
    .sort((a,b) => a.start - b.start);
  const finish = records.find(r => r.type === 'finish');
  const complete = !!parent?.length && !incomplete && !finish?.incomplete && !missing.size && [...children.values()].every(r =>
    time(r.start) && time(r.end) && r.start >= run && r.start <= r.end && r.end <= end);
  const failures = rows.filter(failed).sort((a,b) => a.end - b.end).map(r => ({
    ...context(r), at: r.end, attempt: r.attempt, retry: r.retry,
    reason: r.failure?.reason ?? 'unknown', code: r.failure?.code ?? null }));
  // Only gaps between turns are measurable. Never charge elapsed time after a terminal stop.
  if (!complete) for (const e of episodes) e.idleMs = null;
  let previous;
  for (const row of complete ? rows : []) {
    if (previous && row.start > previous.end) {
      const start = previous.end, idleMs = row.start - start;
      const explicit = episodes.find(e => e.start <= start && (e.end === null || e.end >= row.start));
      if (explicit) {
        if (explicit.end !== null) explicit.idleMs += idleMs;
      } else if (idleMs >= 60000) {
        const reason = previous.role === 'coordinator' ? previous.failure?.reason : null;
        episodes.push({ start, end: row.start, idleMs, reason: reason ?? 'unknown',
          role: reason ? 'coordinator' : null,
          resumedBy: row.resumedBy ?? 'unknown' });
      }
    }
    if (!previous || row.end >= previous.end) previous = row;
  }
  episodes.sort((a,b) => a.start - b.start);
  const byReason = {}, byResume = {};
  let idleMs = 0;
  for (const e of episodes) {
    const group = byReason[e.reason] ??= { count: 0, idleMs: complete ? 0 : null };
    group.count++;
    if (e.resumedBy) byResume[e.resumedBy] = (byResume[e.resumedBy] ?? 0) + 1;
    if (e.idleMs !== null) { idleMs += e.idleMs; group.idleMs += e.idleMs; }
  }
  const status = open ? (open.reason === 'manual' ? 'paused' : 'blocked') : finish ? 'finished' : 'unknown';
  const owner = !!byResume.owner || records.some(r => r.type === 'intervention');
  let autonomous = null;
  if (status === 'blocked' || (status === 'finished' && owner)) autonomous = false;
  else if (status === 'finished' && complete && !byResume.unknown) autonomous = true;
  return { episodes, failures, summary: { status, autonomous, complete, count: episodes.length,
    idleMs: complete ? idleMs : null, byReason, byResume, failedTurns: failures.length,
    retries: rows.filter(r => r.retry).length } };
}

export function autonomy(records) {
  const runs = new Map();
  for (const row of records) {
    const key = row.parent + '/' + row.run;
    if (row.type === 'skills' && !runs.has(key)) runs.set(key, null);
    if (row.type === 'resume') runs.set(key, null);
    if (row.type === 'interruptions') runs.set(key, row.summary.autonomous);
  }
  const known = [...runs.values()].filter(v => typeof v === 'boolean');
  const autonomous = known.filter(Boolean).length, assessed = known.length;
  return { autonomous, assessed, unknown: runs.size - assessed,
    percent: assessed ? Math.round(1000 * autonomous / assessed) / 10 : null };
}
