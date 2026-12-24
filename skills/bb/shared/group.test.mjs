import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { groupDecision, nextGroup } from './group.mjs';
import { statistics } from './review.mjs';
import { selection } from './schedule.mjs';

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const clean = { base, head, current: { base, head }, accepted: true, verdict: 'CLEAN', findings: [] };
const p2 = { id: 'CORR-0021', severity: 'P2', verdict: 'confirmed', disposition: 'required' };
const pending = { ...clean, verdict: 'CHANGES_REQUESTED', findings: [p2] };
const decide = (...reports) => groupDecision({
  prs: reports.map((_, i) => 'app#' + i),
  reports: reports.map((row, i) => ({ ...row, pr: 'app#' + i })),
});

test('missing or duplicate reports never cover a linked PR', () => {
  const prs = ['app#1', 'home#2'];
  const report = { ...clean, pr: prs[0] };
  assert.equal(groupDecision({ prs, reports: [report] }), 'BLOCKED');
  assert.equal(groupDecision({ prs, reports: [report, report] }), 'BLOCKED');
});

test('advance only after all merges and verified progress in the chosen group', () => {
  const prs = ['app#1', 'home#2'];
  const tasks = [{ id: '1.1', done: true }, { id: '1.2', done: true }, { id: '2.1', done: false }];
  const input = { prs, merged: [...prs].reverse(), selected: ['1.1', '1.2'], tasks, mode: 'auto' };
  assert.equal(nextGroup(input), 'NEXT');
  assert.equal(nextGroup({ ...input, mode: 'once' }), 'DONE');
  assert.equal(nextGroup({ ...input, mode: 'pause' }), 'PAUSE');
  assert.equal(nextGroup({ ...input, tasks: tasks.slice(0, 2) }), 'DONE');
  for (const patch of [{ merged: [prs[0]] }, { tasks: tasks.slice(1) }, { selected: ['2.1'] },
    { tasks: [...tasks, tasks[0]] }, { selected: [] }, { mode: undefined }])
    assert.equal(nextGroup({ ...input, ...patch }), 'BLOCKED');
});

test('all reviewed versions must match, even after a debt-only push', () => {
  assert.equal(decide(), 'BLOCKED');
  assert.equal(decide(clean), 'READY');
  for (const change of [{ current: { base, head: 'c' } }, { current: { head, base: 'c' } },
    { verdict: 'BLOCKED' }, { accepted: undefined }, { findings: undefined }, { verdict: 'CHANGES_REQUESTED' }])
    assert.equal(decide(clean, { ...clean, ...change }), 'BLOCKED');
  assert.equal(decide(pending, { ...clean, verdict: 'NEEDS_OWNER' }), 'NEEDS_OWNER');
  assert.equal(decide({ ...clean, findings: [{ ...p2, disposition: 'ask' }] }), 'NEEDS_OWNER');
});

test('open P0/P1 override recommendations and saving P2 cannot satisfy acceptance', () => {
  for (const severity of ['P0', 'P1']) {
    const item = { ...p2, severity, saved: true };
    assert.equal(decide(pending, { ...pending, findings: [item] }), 'FIX');
    assert.equal(decide({ ...clean, findings: [{ ...item, disposition: 'recommended' }] }), 'FIX');
  }
  assert.equal(decide({ ...pending, accepted: false, findings: [{ ...p2, saved: true }] }), 'FIX');
  assert.equal(decide({ ...pending, findings: [{ ...p2, severity: 'P3' }] }), 'FIX');
});

test('only confirmed, recorded P2 can carry over, P3 advice remains in the report', () => {
  assert.equal(decide(clean, pending), 'SAVE');
  assert.equal(decide({ ...pending, findings: [{ ...p2, saved: true }] }), 'READY');
  assert.equal(decide({ ...pending, findings: [{ ...p2, verdict: 'suspected' }] }), 'BLOCKED');
  assert.equal(decide({ ...clean, findings: [p2] }), 'BLOCKED');
  const advice = { ...p2, disposition: 'recommended' };
  assert.equal(decide({ ...clean, findings: [advice] }), 'SAVE');
  assert.equal(decide({ ...clean, findings: [{ ...advice, severity: 'P3' }] }), 'READY');
});

test('a later group starts a full review and has its own initial contributions', () => {
  const applicable = ['tests', 'correctness'];
  const plans = [1, 3].map(round => selection({ object: 'app/' + round, round, applicable }));
  assert.deepEqual(plans[1].queue, ['correctness', 'tests']);
  const observations = [1, 2, 3].map(round => ({ ...p2, id: 'CORR-' + round, round, roles: ['correctness'] }));
  const stats = statistics(observations, [], [], {}, [], { plans });
  assert.deepEqual(stats.calculated.contributions, { 'initial/correctness': 2, 'repeat/correctness': 1 });
});

const operation = fileURLToPath(new URL('./operation.mjs', import.meta.url));
const source = 'https://github.com/example/app/pull/42#discussion_r123';
const debt = { action: 'debt', change: 'test-change', capability: 'account/session', head, source,
  ...p2, title: 'Повторное чтение', requirement: 'Вход', scenario: 'Повтор', task: '2.1',
  problem: 'Второе чтение при повторе', check: 'Сверить счётчик' };

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'bb-debt-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const root = join(cwd, 'openspec');
  const change = join(root, 'changes', debt.change);
  const spec = join(change, 'specs', debt.capability);
  mkdirSync(spec, { recursive: true });
  writeFileSync(join(spec, 'spec.md'), '# Spec');
  function run(input) {
    const result = spawnSync(process.execPath, [operation], { cwd, encoding: 'utf8', input: JSON.stringify(input) });
    assert.ifError(result.error);
    return result;
  }
  return { cwd, root, change, spec, run };
}

test('debt CLI records a delta once, survives archive and preserves legacy IDs per PR', t => {
  const { cwd, root, change, spec, run } = fixture(t);
  const saved = run(debt);
  assert.equal(saved.status, 0, saved.stderr);
  const { path, added, key } = JSON.parse(saved.stdout);
  assert.equal(added, true);
  assert.equal(key, 'example/app#42/CORR-0021');
  assert.equal(path, join('openspec', 'debt', 'account', 'session.md'));
  const read = () => readFileSync(join(cwd, path), 'utf8');
  const original = read();
  for (const field of [source, head, debt.requirement, debt.scenario, debt.task, debt.problem, debt.check])
    assert.ok(original.includes(field));
  mkdirSync(join(root, 'specs', 'account'), { recursive: true });
  renameSync(spec, join(root, 'specs', debt.capability));
  renameSync(change, join(root, 'changes', 'archive'));
  assert.equal(JSON.parse(run({ ...debt, head: base }).stdout).added, false);
  assert.equal(read(), original);
  for (const id of ['R1', 'LOCAL-TEST-0001']) {
    for (const pr of [42, 43]) {
      const row = { ...debt, id, source: source.replace('42', pr) };
      assert.equal(JSON.parse(run(row).stdout).added, true);
      assert.equal(JSON.parse(run(row).stdout).added, false);
    }
  }
  assert.equal(read().match(/<!-- debt /g).length, 5);
});

test('unmapped capabilities and ineligible findings cannot create debt', t => {
  const { run, root } = fixture(t);
  for (const patch of [{ capability: 'unknown' }, { capability: '../outside' }, { disposition: 'ask' },
    { severity: 'P1' }, { severity: 'P3' }, { verdict: 'suspected' }, { source: 'no-pr' }, { id: '' }]) {
    const result = run({ ...debt, ...patch });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unknown capability|Expected a/);
  }
  assert.equal(existsSync(join(root, 'debt')), false);
});
