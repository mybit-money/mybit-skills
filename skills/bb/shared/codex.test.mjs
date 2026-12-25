import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect, measure, readEvents } from './metrics.mjs';
import { contextUsage } from './context.mjs';
import { statistics } from './review.mjs';
import { record, startRun } from './runs.mjs';
import { snapshots, weeklyReport, currentPoint } from './weekly.mjs';

const env = { BB_THREAD_ID: 'thr_parent' };
const task = { thread: 'thr_test', stage: 'fix', round: 1, role: 'worker',
  provider: 'codex', model: 'test', reasoning: 'low' };
const rates = { 'codex/test': { input: 5, cached: 1, output: 10, source: 'fixture', asOf: '2026-01-01' } };
const line = (at, type, payload) => JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload });
const call = (at, id, input, cache, output, total) => line(at, 'token_usage_record', {
  response_id: id, usage: { input_tokens: input, cached_input_tokens: cache, output_tokens: output,
    reasoning_output_tokens: 0, total_tokens: input + output }, turn_token_usage: { total_tokens: total }
});
const marker = (at, id) => line(at, 'compacted', { compaction_response_id: id,
  latest_token_usage_record: JSON.parse(compact).payload, message: 'PRIVATE' });
const compact = call(39, 'compact', 100, 90, 8, 160);
const lines = [call(15, 'first', 50, 20, 2, 52), compact, compact, marker(40, 'compact'), marker(40, 'compact'),
  line(41, 'event_msg', { type: 'token_count', info: { last_token_usage: {
    input_tokens: 0, output_tokens: 0, total_tokens: 30 } } }),
  call(60, 'next', 20, 0, 1, 181), call(80, 'warm', 25, 20, 2, 208)];
const base = { inputTokens: 95, cachedInputTokens: 40, outputTokens: 5, totalTokens: 100, reasoningOutputTokens: 0 };
const full = { inputTokens: 195, cachedInputTokens: 130, outputTokens: 13, totalTokens: 208, reasoningOutputTokens: 0 };
function events(total) {
  const item = { type: 'contextCompaction', id: 'hidden', text: 'PRIVATE' };
  const page = [['turn/started', 10], ['item/started', 20, { item }], ['item/completed', 45, { item }],
    ['item/completed', 46, { item }], ['thread/tokenUsage/updated', 90, { providerThreadId: 'session', tokenUsage: { total } }],
    ['turn/completed', 100, { status: 'completed' }]];
  return readEvents(task.thread, () => page.map(([type, createdAt, data], i) =>
    ({ threadId: task.thread, seq: i+1, scope: { turnId: 'a' }, type, createdAt, data })));
}
const input = { run: 1, tasks: [task], report: true, end: 100, rates };

test('omitted and already included compact give identical summaries and preserve cumulative BB baseline', () => {
  for (const total of [base, full]) {
    const report = collect(input, { env, load: () => events(total), read: () => lines });
    const [row] = report.added;
    assert.deepEqual(row.tokens, full);
    assert.deepEqual(row.total, total);
    assert.equal(row.uncached_input, 65);
    assert.equal(row.peak_context, 108);
    assert.equal(row.average_context, 52);
    for (const group of [report.total, report.stages[0], report.checks[0], report.breakdown[1].byRole.worker]) {
      assert.equal(group.model_calls, 4);
      assert.equal(group.totalTokens, 208);
      assert.equal(group.context_compactions, 1);
    }
    const [detail] = report.compactions;
    assert.equal(detail.durationMs, 25);
    assert.equal(detail.estimatedReductionPct, 70);
    assert.equal(detail.nextReductionPct, 80);
    assert.equal(detail.tokens.uncached_input, 10);
    assert.equal(detail.tokens.estimatedUsd, 220 / 1e6);
    assert.deepEqual(detail.following.map(c => c.cacheHitPct), [0, 80]);
    assert.equal(detail.following[0].estimatedUsd, 110 / 1e6);
    assert.ok(Math.abs(detail.following[0].estimatedCacheEffectUsd - 72 / 1e6) < 1e-12);
    const summary = statistics([], [row, row]);
    assert.equal(summary.calculated.tokens, 208);
    assert.equal(summary.calculated.model_calls, 4);
    assert.equal(summary.compactions[0].tokens.estimatedUsd, null);
    assert.equal(summary.compactions[0].following[0].estimatedCacheEffectUsd, null);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE|hidden|response_id/);
    const next = measure([{ type: 'turn/started', turn: 'a', at: 10 }, { type: 'turn/started', turn: 'b', at: 110 },
      { type: 'thread/tokenUsage/updated', turn: 'b', session: 'session', total: { totalTokens: total.totalTokens + 12 } },
      { type: 'turn/completed', turn: 'b', at: 120 }], [row]);
    assert.equal(next.tokens.totalTokens, 12);
  }
});

test('missing usage, inconsistent records and missing BB history do not invent costs or cache recovery', () => {
  for (const data of [[], lines.slice(1), lines.filter(x => x !== compact), [...lines, '{ "token_usage_record"'],
    [...lines, call(81, 'warm', 24, 20, 3, 208)]]) {
    const r = collect(input, { env, load: () => events(base), read: () => data });
    assert.equal(r.total.model_calls, null);
    assert.equal(r.total.unverifiedCompactionTurns, 1);
    assert.equal(r.breakdown[1].total.cost, null);
    assert.equal(r.compactions[0].durationMs, 25);
    assert.equal(r.compactions[0].nextInput, null);
    assert.equal(r.total.totalTokens, base.totalTokens);
  }
  const sample = measure(events(base));
  assert.equal(contextUsage(sample, lines).compactions[0].durationMs, null);
  const two = contextUsage(sample, [...lines, call(94, 'second', 50, 45, 2, 260), marker(95, 'second')]);
  assert.equal(two.model_calls, 5);
  assert.equal(two.tokens.totalTokens, 260);
  assert.equal(two.compactions[0].following.length, 2);
  assert.equal(two.compactions[1].nextInput, null);
  const partial = contextUsage(measure(events(full)), [...lines, call(94, 'second', 50, 45, 2, 260), marker(95, 'second')]);
  assert.equal(partial.tokens.totalTokens, 260);
});

test('conflicting compact and mismatched model do not receive a price', () => {
  for (const data of [[...lines, call(90, 'compact', 100, 91, 8, 160)],
    [lines[0], line(39, 'token_usage_record', { ...JSON.parse(compact).payload, model: 'other' }), ...lines.slice(3)]]) {
    const report = collect(input, { env, load: () => events(base), read: () => data });
    assert.equal(report.breakdown[1].total.cost, null);
    assert.equal(report.compactions[0].tokens?.estimatedUsd ?? null, null);
  }
});

const snap = (at, used, reset = 9000, slot = 'primary', minutes = 10080) =>
  line(at, 'event_msg', { type: 'token_count', rate_limits: { limit_id: 'codex',
    [slot]: { window_minutes: minutes, resets_at: reset, used_percent: used } } });

test('account windows use elapsed boundaries, not sums of concurrent checks or token shares', () => {
  const end = 3600000;
  const points = snapshots([snap(0, 10), snap(100, 99, 9000, 'secondary', 300),
    snap(end, 13, 9001, 'secondary'), snap(end, 13)], 0, end);
  const rows = [task, task].map(t => ({ ...t, start: 0, end }));
  const r = weeklyReport(points.reverse(), rows, 0, end);
  for (const span of [r.run, r.rounds[0], r.stages[0]]) {
    assert.equal(span.segments.length, 1);
    assert.equal(span.deltaPp, 3);
    assert.equal(span.perHourPp, 3);
    assert.equal(span.remaining, 87);
  }
  const rounded = weeklyReport(snapshots([snap(0, 1), snap(20, 1)], 0, 20), [], 0, 20);
  assert.equal(rounded.rounded, true);
  assert.equal(rounded.run.deltaPp, 0);
});

test('reset, counter decrease, missing or stale boundaries yield segments without a run delta', () => {
  for (const end of [snap(80, 5), snap(80, 45, 12000)]) {
    const points = snapshots([snap(0, 30), snap(20, 31), end], 0, 100);
    const { run } = weeklyReport(points, [], 0, 100);
    assert.equal(run.deltaPp, null);
    assert.equal(run.perHourPp, null);
    assert.equal(run.segments.length, 2);
    assert.equal(run.segments[0].deltaPp, 1);
  }
  for (const data of [[], [snap(0, 5)], [snap(0, 5), snap(30, 6)], [snap(0, -1), snap(600000, 110)]]) {
    const { run } = weeklyReport(snapshots(data, 0, 600000), [], 0, 600000);
    assert.equal(run.deltaPp, null);
    assert.equal(run.remaining, null);
  }
  assert.equal(currentPoint({ codex: { status: 'ok', windows: [
    { kind: 'weekly', usedPercent: 12, resetsAt: new Date(500000).toISOString() }] } }, 1).used, 12);
});

test('weekly data stays local, history opt-out, replay and disabled collection never write metrics', t => {
  const home = mkdtempSync(join(tmpdir(), 'codex-metrics-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = { env, home, load: () => events(base), read: () => [...lines, snap(1, 10), snap(99, 11)] };
  const report = collect({ ...input, save_history: true }, options);
  assert.equal(report.weekly.run.deltaPp, 1);
  assert.doesNotMatch(readFileSync(report.history, 'utf8'), /rate_limits|weekly|PRIVATE|resetsAt|response_id/);
  const manifest = startRun(home, { config: { artifacts: { enabled: true } }, thread: 'thr_test', change: 'fixture' });
  assert.throws(() => record(manifest, { kind: 'metrics', content: report.weekly }), /account usage/);
  assert.throws(() => record(manifest, { kind: 'state', content: JSON.stringify(report.weekly.run) }), /account usage/);
  const records = [{ ...task, ...measure(events(base)), type: 'turn' }];
  let liveReads = 0;
  const replay = collect({ run: 1, replay: true, report: true, records, liveUsage: true },
    { ...options, current: () => liveReads++ });
  assert.equal(replay.history, null);
  assert.equal(replay.total.totalTokens, 208);
  assert.equal(records[0].tokens.totalTokens, 100);
  assert.equal(replay.weekly.run.deltaPp, 1);
  const missing = collect({ run: 1, replay: true, report: true, records, liveUsage: true },
    { ...options, read: () => [], current: () => liveReads++ });
  assert.equal(missing.weekly.run.deltaPp, null);
  assert.equal(missing.total.totalTokens, 100);
  assert.equal(liveReads, 0);
  assert.throws(() => collect({ run: 1, replay: true, save_history: true }, options), /read-only/);
  assert.equal(collect(input, options).history, null);
  assert.deepEqual(collect({ ...input, enabled: false }, { read: () => assert.fail() }), { disabled: true });
});

test('only the current report can supplement a stale endpoint with the weekly BB window', () => {
  const start = Date.now() - 600000;
  const reset = Math.floor(start / 1000) + 3600;
  const current = () => ({ codex: { status: 'ok', accountEmail: 'PRIVATE', windows: [
    { kind: 'weekly', usedPercent: 16, resetsAt: new Date(reset * 1000).toISOString() }] } });
  const r = collect({ run: start, report: true, liveUsage: true, coordinatorSession: 'parent' },
    { env, read: () => [snap(start, 15, reset)], current });
  assert.equal(r.weekly.run.deltaPp, 1);
  assert.doesNotMatch(JSON.stringify(r), /PRIVATE/);
});
