import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect, readEvents } from './metrics.mjs';
import { autonomy } from './interruptions.mjs';
import { criticalPath } from './breakdown.mjs';
import { record, startRun } from './runs.mjs';

const env = { BB_THREAD_ID: 'thr_parent', BB_PROJECT_ID: 'proj_test' };
const task = { role: 'validator', group: 2, selected: ['3.13'], round: 4, thread: 'thr_child',
  stage: 'review', provider: 'test', model: 'test-model', reasoning: 'high' };
const point = { group: 2, selected: ['3.13'], role: 'validator', round: 4, planVersion: 0 };
const run = 100;
function turn(id, start, end, { owner, policy, retry, child } = {}) {
  const event = (type, createdAt, data = {}) => ({ type, createdAt, scope: { turnId: id }, data });
  return [
    event('client/turn/requested', start - 1, { requestId: id, initiator: owner ? 'user' : 'system',
      input: 'PRIVATE', senderThreadId: child ? 'thr_child' : null, retryOfRequestId: retry ? 'prior' : null }),
    event('turn/started', start),
    event('turn/input/accepted', start, { clientRequestId: id }),
    ...policy ? [event('provider/error', end - 1, { errorInfo: { category: 'policy', providerCode: 'cyberPolicy' },
      detail: 'PRIVATE', willRetry: false })] : [],
    ...end ? [event('turn/completed', end, { status: policy ? 'failed' : 'completed' })] : [],
  ];
}
function log(rows) {
  return threadId => readEvents(threadId, () => rows.map((row, i) => ({ ...row, threadId, seq: i + 1 })));
}

test('a failed role is not a pause, three overlapping turns give one actual gap and a BB retry', () => {
  const parent = log([...turn('a', 1, 200), ...turn('b', 110000, 120000, { policy: true }),
    ...turn('c', 198000, null, { retry: true })]);
  const child = log(turn('d', 150, 115000, { policy: true }));
  const data = collect({ run, tasks: [task, task], report: true, finished: true },
    { env, load: id => id === task.thread ? child(id) : parent(id) });
  const stats = data.interruptions;
  assert.equal(stats.idleMs, 78000);
  assert.equal(stats.count, 1);
  assert.equal(stats.byReason.provider_policy.idleMs, 78000);
  assert.equal(stats.byResume.bb, 1);
  assert.equal(stats.retries, 1);
  assert.equal(stats.failedTurns, 2);
  assert.equal(stats.autonomous, true);
  assert.deepEqual(data.failures.map(f => f.role), ['validator', 'coordinator']);
  assert.equal(data.failures[0].code, 'cyberPolicy');
  assert.deepEqual(data.failures[0].selected, ['3.13']);
  assert.equal(JSON.stringify(data).includes('PRIVATE'), false);
});

test('stop survives restart, terminal block has no invented duration, resume excludes concurrent work', t => {
  const home = mkdtempSync(join(tmpdir(), 'bb-stops-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const parent = log([...turn('a', 1, 1000), ...turn('b', 151000, 152000, { owner: true }),
    ...turn('unrelated', 399999, 400000)]);
  const options = { env, home, load: id => id === task.thread ? log(turn('child', 500, 101000))(id) : parent(id) };
  const clock = t.mock.method(Date, 'now');
  const api = (now, input) => {
    clock.mock.mockImplementation(() => now);
    return collect({ run, save_history: true, ...input }, options);
  };
  const stop = { ...point, reason: 'registry', description: 'PRIVATE' };
  const pending = api(900, { report: true, stop });
  assert.equal(pending.interruptions.status, 'blocked');
  assert.equal(pending.episodes[0].idleMs, null);
  assert.equal(pending.interruptions.autonomous, false);
  assert.deepEqual(api(950, { report: true, stop }).added, []);
  api(151300, { resumedBy: 'owner', tasks: [task] });
  assert.deepEqual(api(151400, { resumedBy: 'owner' }).added, []);
  const done = api(151900, { report: true, finished: true });
  assert.equal(done.interruptions.status, 'finished');
  assert.equal(done.interruptions.autonomous, false);
  assert.equal(done.interruptions.idleMs, 50000);
  assert.equal(done.interruptions.byResume.owner, 1);
  assert.equal(done.episodes.length, 1);
  assert.equal(done.episodes[0].reason, 'registry');
  assert.equal(done.episodes[0].group, 2);
  assert.deepEqual(done.episodes[0].selected, ['3.13']);
  const again = api(500000, { report: true, finished: true });
  assert.deepEqual(again.added, []);
  assert.equal(again.elapsedMs, done.elapsedMs);
  assert.deepEqual(again.interruptions, done.interruptions);
  assert.equal(readFileSync(done.history, 'utf8').includes('PRIVATE'), false);
});

test('automatic gaps respect run bounds, threshold, accepted requests and unknown causes', () => {
  const load = log([...turn('old', 1, 50, { policy: true }), ...turn('a', 100100, 100200),
    ...turn('b', 160199, 160200), ...turn('c', 220200, 220300, { owner: true, child: true }),
    ...turn('d', 302000, 303000, { owner: true })]);
  const report = collect({ run: 100100, report: true, finished: true }, { env, load });
  assert.equal(report.interruptions.failedTurns, 0);
  assert.equal(report.interruptions.idleMs, 141700);
  assert.deepEqual(report.episodes.map(e => e.resumedBy), ['agent', 'owner']);
  assert.equal(report.interruptions.byReason.unknown.count, 2);
  assert.equal(report.interruptions.autonomous, false);
});

test('unknown log coverage preserves explicit blockers and does not invent autonomy or idle time', () => {
  const opts = { env, load() { throw Error('PRIVATE'); } };
  const a = collect({ run, report: true, stop: { ...point, reason: 'fix_limit', severity: 'P1' } }, opts);
  assert.equal(a.interruptions.idleMs, null);
  assert.equal(a.episodes[0].severity, 'P1');
  assert.equal(a.history, null);
  const b = collect({ run, records: a.added, report: true, resumedBy: 'unknown', finished: true }, opts);
  assert.equal(b.interruptions.autonomous, null);
  assert.equal(b.interruptions.idleMs, null);
  assert.equal(JSON.stringify([a, b]).includes('PRIVATE'), false);
  assert.throws(() => collect({ run, stop: { ...point, reason: 'PRIVATE' } }, opts), /Invalid/);
  assert.throws(() => collect({ run, stop: { ...point, reason: 'manual', selected: ['private text'] } }, opts), /Invalid/);
});

test('autonomy counts latest outcomes once per run and separates missing coverage', () => {
  const load = log(turn('a', 10, 200));
  const a = collect({ run, report: true, stop: { ...point, reason: 'ci' } }, { env, load });
  const b = collect({ run, report: true, records: a.added, resumedBy: 'external', finished: true }, { env, load });
  const c = collect({ run: run + 1, report: true, finished: true, ownerIntervention: true }, { env, load });
  const d = collect({ run: run + 2, report: true, finished: true }, { env, load: () => [] });
  const e = collect({ run: run + 3, report: true, stop: { ...point, reason: 'permission' } }, { env, load });
  const records = [...a.added, ...b.added, ...c.added, ...d.added, ...e.added];
  assert.deepEqual(autonomy([...records, ...records]), { autonomous: 1, assessed: 3, unknown: 1, percent: 33.3 });
  assert.equal(autonomy([]).percent, null);
});

test('a child can be resumed by its owner or by an unidentified caller', () => {
  const parent = log([...turn('a', 1, 200), ...turn('b', 110000, 120000)]);
  for (const owner of [true, false]) {
    const child = log(turn('d', 90000, 115000, { owner })
      .filter(e => owner || e.type !== 'turn/input/accepted'));
    const data = collect({ run, tasks: [task], report: true, finished: true },
      { env, load: id => id === task.thread ? child(id) : parent(id) });
    assert.equal(data.episodes[0].resumedBy, owner ? 'owner' : 'unknown');
    assert.equal(data.interruptions.autonomous, owner ? false : null);
  }
});

test('a retry already completed at collection retains the failed attempt exactly once', () => {
  const parent = log([...turn('a', 1, 200), ...turn('b', 120000, 121000)]);
  const child = log([...turn('d', 150, 100000, { policy: true }), ...turn('e', 101000, 119000, { retry: true })]);
  const measured = { ...task, dependencies: [] };
  const data = collect({ run, tasks: [measured, measured], report: true, finished: true },
    { env, load: id => id === task.thread ? child(id) : parent(id) });
  assert.equal(data.interruptions.idleMs, 0);
  assert.deepEqual(data.failures.map(f => f.reason), ['provider_policy']);
  assert.equal(data.interruptions.retries, 1);
  const rows = data.added.filter(r => r.type === 'turn');
  assert.deepEqual(rows.map(r => r.attempt), [1, 2]);
  assert.equal(criticalPath(rows).ms, 117850);
  assert.deepEqual(measured.dependencies, []);
});

test('a late completion fills its reserved attempt and restores the retry path', () => {
  const tasks = [{ ...task, dependencies: ['before'] }];
  const first = turn('d', 150, 100000, { policy: true });
  const retry = turn('e', 101000, 119000, { retry: true });
  const read = (events, records = []) => collect({ run, tasks, records }, { env, load: log(events) }).added;
  const pending = read([...first.slice(0, -1), ...retry]);
  const second = pending.find(r => r.turn === 'e');
  assert.equal(second.attempt, 2);
  assert.deepEqual(second.dependencies, ['before', 'd']);
  const recovered = read([...first, ...retry], pending);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].attempt, 1);
  assert.deepEqual(recovered[0].dependencies, ['before']);
  const before = { turn: 'before', start: 100, end: 150, dependencies: [] };
  assert.equal(criticalPath([before, second, ...recovered]).ms, 117900);
  assert.deepEqual(read([...first, ...retry], [...pending, ...recovered]), []);
});

test('a retry in a later read reuses the known predecessor only in the same plan', () => {
  const measured = { ...task, dependencies: [] };
  const { added } = collect({ run, tasks: [measured] },
    { env, load: log(turn('d', 150, 100000, { policy: true })) });
  const retry = log(turn('e', 101000, 119000, { retry: true }));
  const read = planVersion => collect({ run, records: added, tasks: [{ ...measured, planVersion }] },
    { env, load: retry }).added[0];
  assert.deepEqual(read(0).dependencies, ['d']);
  assert.equal(read(1).dependencies, null);
});

test('another turn cannot fill a known missing completion', () => {
  const parent = log(turn('a', 1, 200));
  const { added } = collect({ run, tasks: [task] }, { env, load: log(turn('d', 150, null)) });
  const child = log(turn('e', 101000, 119000));
  const data = collect({ run, records: added, tasks: [task], report: true },
    { env, load: id => id === task.thread ? child(id) : parent(id) });
  assert.equal(data.interruptions.idleMs, null);
  const recovered = collect({ run, records: [...added, ...data.added], tasks: [task], report: true },
    { env, load: id => id === task.thread ? log(turn('d', 150, 100000))(id) : parent(id) });
  assert.equal(recovered.interruptions.idleMs, 0);
});

test('a missing child measurement remains unknown until collected and cannot hide idle work', () => {
  const parent = log([...turn('a', 1, 200), ...turn('b', 110000, 120000)]);
  const child = log(turn('d', 150, 115000));
  const opts = { env, load: id => id === task.thread ? child(id) : parent(id) };
  const { added } = collect({ run, tasks: [task, task] }, { env, load: () => [] });
  assert.equal(added.length, 1);
  const report = { run, records: added, report: true };
  assert.equal(collect(report, opts).interruptions.idleMs, null);
  const recovered = collect({ ...report, tasks: [task], finished: true }, opts);
  assert.equal(recovered.interruptions.idleMs, 0);
  assert.equal(recovered.interruptions.autonomous, true);
});

test('a status check cannot close a manual pause, replay cannot write or resume', () => {
  const opts = { env, load: log(turn('a', 1, 200)) };
  const { added } = collect({ run, stop: { ...point, reason: 'manual' }, report: true }, opts);
  const replay = { run, report: true, records: added, replay: true };
  const result = collect(replay, opts);
  assert.equal(result.interruptions.status, 'paused');
  assert.equal(result.interruptions.autonomous, null);
  assert.equal(result.episodes[0].end, null);
  assert.deepEqual(result.added, []);
  assert.throws(() => collect({ ...replay, resumedBy: 'owner' }, opts), /Invalid/);
  assert.throws(() => collect({ ...replay, save_history: true }, opts), /read-only/);
  assert.throws(() => collect({ ...replay, replay: false, finished: true }, opts), /Invalid/);
});

test('history opt-out allows Markdown totals but excludes events and individual measurements', t => {
  const home = mkdtempSync(join(tmpdir(), 'bb-private-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const input = { run, stop: { ...point, reason: 'ci' }, report: true, save_history: true };
  const disabled = collect({ ...input, effectiveConfig: { metrics: { enabled: false } } },
    { env, home, load: () => assert.fail() });
  assert.deepEqual(disabled, { disabled: true });
  const config = { metrics: { save_history: false }, artifacts: { enabled: true } };
  const res = collect({ ...input, effectiveConfig: config }, { env, home, load: log(turn('a', 1, 200, { policy: true })) });
  assert.equal(res.history, null);
  assert.deepEqual(readdirSync(home), []);
  const manifest = startRun(home, { config, thread: env.BB_THREAD_ID, change: 'test', run });
  assert.equal(record(manifest, { kind: 'metrics', content: res }), null);
  assert.equal(res.failures.length, 1);
  for (const content of [res.interruptions, res.episodes, res.added, { failures: res.failures },
    res.failures, JSON.stringify(res.failures)])
    assert.throws(() => record(manifest, { kind: 'state', content }), /Remove interruption/);
  assert.ok(record(manifest, { kind: 'state', content: { failures: ['lint'] } }));
  const report = value => record(manifest, { kind: 'report', role: 'spec',
    content: '# Report\n~~~json\n' + JSON.stringify(value, null, 2) + '\n~~~' });
  assert.ok(report(res.interruptions));
  for (const detail of [res.failures, res.episodes, res.added, { weekly: {} },
    { type: 'turn', totalTokens: 100 }, { type: 'provider/error', data: { detail: 'PRIVATE' } }])
    assert.throws(() => report(detail));
});
