import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collect, measure, readEvents, summarize } from './metrics.mjs';

const env = { BB_THREAD_ID: 'thr_parent', BB_PROJECT_ID: 'proj_test' };

test('run snapshot is retained once and never counted as a turn', () => {
  const input = { run: 42, start: true, report: true };
  const start = collect({ ...input, entrySkill: 'bb-review',
    entrypoint: join(import.meta.dirname, '..', 'bb-review', 'SKILL.md') }, { env });
  assert.equal(start.total, null);
  assert.match(start.skills.entrySha256, /^[a-f0-9]{64}$/);
  assert.equal(start.skills.entrySha256, start.skills.local['bb-review']);
  assert.equal(start.skills.entryMatchesLocal, true);
  const retry = collect({ ...input, records: start.added }, { env });
  assert.deepEqual(retry.skills, start.skills);
  assert.deepEqual(retry.added, []);
  assert.equal(collect({ run: 42, report: true }, { env }).skills, null);
});

test('snapshot detects a different entrypoint and persists only prompt hashes and supported settings', t => {
  const home = mkdtempSync(join(tmpdir(), 'bb-metrics-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const entrypoint = join(home, 'SKILL.md');
  writeFileSync(entrypoint, 'Different entry instructions');
  const prompt = 'PRIVATE request';
  const config = {
    worker: { model: 'test-model', token: 'PRIVATE' },
    dimensions: { spec: { reasoning: 'high' }, custom: { model: 'PRIVATE' } },
    metrics: { save_history: true, token: 'PRIVATE' },
    max_parallel: 2,
    skills_root: 'PRIVATE',
  };
  const start = collect({ run: 42, start: true, save_history: true, entrySkill: 'bb-review',
    entrypoint, prompt, effectiveConfig: config }, { env, home });
  const history = readFileSync(start.history, 'utf8');
  assert.equal(history.includes('PRIVATE'), false);
  assert.equal(history.includes('Different entry instructions'), false);
  const { skills } = collect({ run: 42, report: true, save_history: true }, { env, home });
  assert.equal(skills.entryMatchesLocal, false);
  assert.equal(skills.prompts.requestSha256, createHash('sha256').update(prompt).digest('hex'));
  assert.match(skills.prompts.localExamplesSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(skills.effectiveConfig.worker, { provider: null, model: 'test-model', reasoning: null });
  assert.equal(skills.effectiveConfig.dimensions.spec.reasoning, 'high');
  assert.equal(skills.effectiveConfig.max_parallel, 2);
  assert.equal(skills.effectiveConfig.metrics.save_history, true);
  const missing = collect({ run: 43, start: true, report: true, entrySkill: 'bb-review',
    entrypoint: join(home, 'missing.md') }, { env }).skills;
  assert.equal(missing.entryMatchesLocal, null);
  assert.equal(missing.prompts.requestSha256, null);
  assert.equal(missing.effectiveConfig, null);
});
const task = { thread: 'thr_one', provider: 'codex', role: 'lean', round: 1, stage: 'review' };
function turn(id, start, end, total, session = 'one') {
  return [
    { type: 'client/turn/requested', model: 'test-model', reasoning: 'high', prompt: 'PRIVATE' },
    { type: 'turn/started', turn: id, at: start, session },
    ...total ? [{ type: 'thread/tokenUsage/updated', turn: id, session, total }] : [],
    { type: 'turn/completed', turn: id, at: end, session, status: 'completed' },
  ];
}
const first = turn('a', 100, 400, { totalTokens: 110, inputTokens: 100, cachedInputTokens: 75,
  outputTokens: 10, reasoningOutputTokens: 3 });
const second = turn('b', 500, 700, { totalTokens: 160, inputTokens: 140, cachedInputTokens: 80,
  outputTokens: 20, reasoningOutputTokens: 7 });

test('report restores sanitized reasons, revisions and phase without raw content', () => {
  const deps = { env: { BB_THREAD_ID: 'thr_parent' }, load: () => first };
  const row = { key: 'r1', primary: 'REV', verdict: 'confirmed', disposition: 'required', title: 'PRIVATE' };
  const plans = [{ object: 'app/57', round: 1, queue: ['lean'], decisions: [
    { role: 'lean', selected: true, trigger_reason: ['initial'], text: 'PRIVATE' }
  ] }];
  const data = collect({ run: 1, plans, maps: [{ round: 1, findings: [] }, { round: 1, findings: [row] }],
    tasks: [{ ...task, ready: 90, dependencies: [], wait_reason: 'slot' }] }, deps);
  const report = collect({ run: 1, records: data.added, report: true }, deps);
  assert.equal(report.breakdown[1].late_findings[0].key, 'r1');
  assert.equal(report.breakdown[1].waits.slot, 10);
  assert.deepEqual(report.breakdown[1].plans[0].decisions[0].trigger_reason, ['initial']);
  assert.equal(report.total.totalTokens, 110);
  assert.equal(JSON.stringify([data, report]).includes('PRIVATE'), false);
});

test('a replan isolates coverage and maps, including before the first new measurement', () => {
  const deps = { env, load: () => first };
  const plan = { object: 'app/57', round: 1, queue: ['lean'], decisions: [] };
  const issue = { key: 'old', primary: 'LEAN', verdict: 'confirmed', disposition: 'required' };
  const old = collect({ run: 1, plans: [plan], tasks: [task], round: 1, findings: { lean: ['confirmed'] },
    maps: [{ round: 1, findings: [issue] }] }, deps);
  const current = { ...plan, planVersion: 1 };
  const inputs = { run: 1, records: old.added, report: true, plans: [current] };
  const pending = collect(inputs, deps).breakdown[1];
  assert.deepEqual(pending.missing, ['lean']);
  assert.deepEqual(pending.findings, {});
  assert.equal(pending.late_findings, null);
  assert.equal(pending.total.attempts, 1);
  assert.equal(pending.checks.attempts, 0);
  const carry = { ...issue, key: 'current', id: 'LEAN-0003', history: 'carryover' };
  const next = collect({ ...inputs, tasks: [{ ...task, planVersion: 1, thread: 'thr_new' }],
    maps: [{ round: 1, planVersion: 1, findings: [carry] },
      { round: 1, planVersion: 1, findings: [carry, { ...issue, key: 'late' }] }] }, deps);
  const report = collect({ run: 1, records: [...old.added, ...next.added], report: true }, deps);
  const active = report.breakdown[1];
  assert.equal(active.planVersion, 1);
  assert.deepEqual(active.missing, []);
  assert.equal(active.checks.attempts, 1);
  assert.equal(active.total.attempts, 2);
  assert.equal(report.total.totalTokens, 220);
  assert.equal(report.checks.find(c => c.planVersion === 1).findings, null);
  assert.deepEqual(active.late_findings.map(x => x.key), ['late']);
  assert.deepEqual(active.findings.LEAN.required, { count: 2, fresh: 1, carried: 1 });
});

test('an unmeasured plan still reports missing directions', () => {
  const plans = [{ object: 'app/57', round: 1, queue: ['lean'], decisions: [] }];
  const result = collect({ run: 1, plans, report: true, tasks: [task] }, { env, load: () => [] });
  assert.deepEqual(result.breakdown[1].missing, ['lean']);
  assert.equal(result.total, null);
});

test('raw bb pages use seq, discard messages and use total instead of last', () => {
  const page = Array.from({ length: 200 }, (_, i) => ({
    threadId: 'thr_one', seq: i * 2 + 1, type: 'item/completed', data: { text: 'PRIVATE' },
  }));
  const event = (seq, type, data = {}) => ({ threadId: 'thr_one', scope: { turnId: 'a' },
    seq, createdAt: seq * 100, type, data });
  page[0] = event(1, 'client/turn/requested', { execution: { model: 'test-model', reasoningLevel: 'high' } });
  page[1] = event(3, 'turn/started');
  const events = readEvents('thr_one', (_, after) => {
    if (!after) return page;
    assert.equal(after, 399);
    return [
      event(400, 'thread/tokenUsage/updated', { tokenUsage: {
        total: { totalTokens: 123, cacheReadInputTokens: 42 }, last: { totalTokens: 9 } } }),
      event(401, 'turn/completed', { status: 'completed' }),
    ];
  });
  assert.equal(JSON.stringify(events).includes('PRIVATE'), false);
  const sample = measure(events);
  assert.equal(sample.tokens.totalTokens, 123);
  assert.equal(sample.tokens.cachedInputTokens, 42);
  assert.equal(sample.reasoning, 'high');
});

test('last cumulative snapshot only, subtract even after bb prunes usage', () => {
  const events = [...first];
  events.splice(2, 0, { ...events[2], total: { totalTokens: 20 } });
  const a = measure(events);
  assert.equal(a.tokens.totalTokens, 110);
  const pruned = first.filter(e => !e.total).concat(second);
  assert.equal(measure(pruned).tokens.totalTokens, null);
  const b = measure(pruned, [a]);
  assert.deepEqual(b.tokens, { totalTokens: 50, inputTokens: 40, cachedInputTokens: 5,
    outputTokens: 10, reasoningOutputTokens: 4 });
  assert.deepEqual(b, measure([...first, ...second]));
});

test('missing usage, session change, counter reset and unfinished turn', () => {
  assert.equal(measure(turn('a', 0, 1)).tokens.totalTokens, null);
  assert.equal(measure([...first, ...turn('b', 500, 600, { totalTokens: 120 }, 'other')]).tokens.totalTokens, null);
  assert.equal(measure([...first, ...turn('b', 500, 600, { totalTokens: 12 })]).tokens.totalTokens, null);
  assert.equal(measure([...first, ...second.slice(0, -1)]), null);
  assert.equal(measure(turn('a', 0, 1, { totalTokens: 0 })).tokens.totalTokens, 0);
});

test('overlapping checks use elapsed time, weighted cache and no double counting', () => {
  const a = { ...task, ...measure(first) };
  const b = { ...task, thread: 'thr_two', role: 'spec', ...measure(turn('a', 200, 600,
    { totalTokens: 320, inputTokens: 300, cachedInputTokens: 25, outputTokens: 20 })) };
  const report = summarize([a, b, a]);
  assert.equal(report.total.wallMs, 500);
  assert.equal(report.total.agentMs, 700);
  assert.equal(report.total.totalTokens, 430);
  assert.equal(report.total.cacheHitPct, 25);
  assert.equal(report.total.reasoningOutputTokens, null);
  assert.equal(report.checks.length, 2);
  assert.equal(report.stages.length, 1);
  const missing = { ...task, ...measure(turn('b', 700, 800)) };
  assert.equal(summarize([a, missing]).total.totalTokens, null);
  assert.equal(summarize([a, missing]).total.missingUsage, 1);
});

test('history stores only metrics, ignores repeated completion, tracks rounds and verdicts', t => {
  const home = mkdtempSync(join(tmpdir(), 'bb-review-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = { home, env, load: () => first };
  const input = { run: 123, tasks: [task], save_history: true, report: true, round: 1,
    findings: { lean: ['duplicate', 'confirmed', 'owner-decision', 'false-positive', 'needs-evidence'] } };
  const report = collect(input, options);
  assert.equal(report.checks[0].findings.found, 5);
  assert.equal(report.checks[0].findings.duplicate, 1);
  assert.equal(collect(input, options).added.length, 0);
  assert.equal(readFileSync(report.history, 'utf8').includes('PRIVATE'), false);
  options.load = () => first.filter(e => !e.total).concat(second);
  const next = collect({ ...input, tasks: [{ ...task, round: 2 }] }, options);
  assert.equal(next.stages.length, 2);
  assert.equal(next.stages[1].totalTokens, 50);
  assert.equal(next.total.totalTokens, 160);
  assert.equal(next.checks[1].findings, null);
  assert.equal(readFileSync(report.history, 'utf8').trim().split('\n').length, 3);
});

test('disabled metrics skip log access entirely', () => {
  const result = collect({ enabled: false, tasks: [task] }, { load: () => assert.fail() });
  assert.deepEqual(result, { disabled: true });
});

test('history opt-out and unavailable logs do not write files or expose raw errors', () => {
  const home = join(tmpdir(), 'unused-' + process.pid);
  const input = { run: 4, report: true, tasks: [task], show_summary: false, show_breakdown: false };
  const res = collect(input, { home, env, load: () => first });
  assert.equal(res.history, null);
  assert.equal(res.total, undefined);
  assert.equal(res.checks, undefined);
  const next = collect({ ...input, records: res.added, show_summary: true },
    { home, env, load: () => { throw Error('PRIVATE'); } });
  assert.equal(next.unavailable.length, 1);
  assert.equal(JSON.stringify(next).includes('PRIVATE'), false);
  assert.equal(existsSync(home), false);
});
