import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { startRun } from './runs.mjs';
import { progress, publication, resume, thread } from './recovery.mjs';
import { nextGroup } from './group.mjs';
import { selection } from './schedule.mjs';

const cli = input => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'operation.mjs')],
  { input: JSON.stringify(input) }));
const run = 1234;
const pr = 'example/app#43', base = 'a'.repeat(40), head = 'b'.repeat(40);
const target = { pr, base, head };
const author = 'reviewer';
const point = { group: 2, stage: 'publication', round: 4, planVersion: 0, mode: 'auto',
  fixRounds: 1, refs: ['@thread:thr_review#msg=34'], selected: ['3.1'] };
function intent(key, body = 'Test') {
  return publication({ run, ...point, ...target, author, key, body });
}
const note = intent('TEST-0021'), summary = intent('summary');
const planned = { ...point, prs: [{ ...target, publications: [note, summary] }] };
const live = { ...target, state: 'OPEN', complete: true, settled: true };
const comment = { author, body: 'Test\r\n\r\n' + note.tag, url: 'https://github.com/example/app/pull/43#discussion_r123' };
const review = { author, body: 'Test\n\n' + summary.tag, url: 'https://github.com/example/app/pull/43#issuecomment-456' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bb-recovery-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const manifest = startRun(root, { run, config: { artifacts: { enabled: true }, metrics: { enabled: false } },
    thread: 'thr_demo', change: 'test-change' });
  return { manifest, run };
}

test('lost response after posting: recover IDs and URLs from GitHub without replaying review', t => {
  const ctx = fixture(t);
  assert.equal(resume(ctx).status, 'BLOCKED');
  const saved = cli({ action: 'progress', ...ctx, point: planned, revision: 0 });
  const check = () => cli({ action: 'resume', ...ctx });
  assert.deepEqual(check(), { ...saved, status: 'VERIFY' });
  const current = [{ ...live, items: [comment, review] }];
  const restored = cli({ action: 'resume', ...ctx, revision: 1, current });
  assert.equal(restored.status, 'RESUME');
  assert.deepEqual(restored.missing, []);
  assert.deepEqual(restored.point.prs[0].publications.map(p => [p.key, p.url]),
    [['TEST-0021', comment.url], ['summary', review.url]]);
  assert.deepEqual(check().point.refs, point.refs);
  assert.equal(check().revision, 2);
  assert.equal(resume({ ...ctx, revision: 2, current }).revision, 2);
  assert.equal(JSON.parse(readFileSync(ctx.manifest)).files.length, 2);
  assert.throws(() => progress({ ...ctx, point: planned, revision: 1 }), /Refresh/);
  assert.equal(resume({ ...ctx, revision: 1, current }).status, 'BLOCKED');
  assert.throws(() => resume({ ...ctx, run: 1235 }), /Wrong run/);
});

test('lost response before posting: only send missing items, never replay a known but deleted message', t => {
  const ctx = fixture(t);
  progress({ ...ctx, point: planned, revision: 0 });
  const read = (items, revision) => resume({ ...ctx, revision, current: [{ ...live, items }] });
  assert.equal(read([], 1).missing.length, 2);
  const partial = read([comment], 1);
  assert.deepEqual(partial.missing, [{ pr, key: 'summary' }]);
  assert.equal(read([review], 2).status, 'BLOCKED');
  assert.equal(read([review, comment], 2).status, 'RESUME');
});

test('mismatched evidence never authorizes a repeat, even without artifacts', () => {
  const snapshot = progress({ run, point: planned, revision: 0 });
  const read = patch => resume({ ...snapshot, current: [{ ...live, items: [comment, review], ...patch }] });
  for (const patch of [{ settled: false }, { complete: false }, { pr: 'example/other#43' },
    { items: [review, review] }, { items: [{ ...comment, body: 'edited ' + note.tag }] },
    { items: [{ ...comment, author: 'other' }] }, { items: [{ ...comment, body: undefined }] },
    { items: [{ ...comment, url: 'https://github.com/example/app/pull/431#issuecomment-1' }] },
    { state: 'CLOSED' }, { state: 'MERGED' }]) assert.equal(read(patch).status, 'BLOCKED', JSON.stringify(patch));
  assert.equal(read({ base: head }).status, 'REPLAN');
  assert.equal(read({ head: base }).status, 'REPLAN');
  assert.equal(read({}).status, 'RESUME');
  assert.throws(() => progress({ ...snapshot, point: { ...planned, round: 5 } }), /publication plan/);
  assert.throws(() => progress({ ...snapshot, point: { ...planned, prs: [] } }), /publication plan/);
});

test('a confirmed partial merge is preserved but cannot advance to new tasks', t => {
  const ctx = fixture(t);
  const linked = { ...target, pr: 'example/home#9' };
  const stage = { ...point, stage: 'merge', prs: [target, linked] };
  const prior = { ...live, state: 'MERGED', mergeCommit: 'c'.repeat(40), onMain: true };
  const other = { ...live, ...linked };
  progress({ ...ctx, point: stage, revision: 0 });
  const verify = (current, revision = 1) => resume({ ...ctx, current, revision });
  assert.equal(verify([prior]).status, 'BLOCKED');
  assert.equal(verify([{ ...prior, onMain: false }, other]).status, 'BLOCKED');
  const saved = verify([prior, other]);
  assert.deepEqual(saved.merged, [pr]);
  const input = { ...point, prs: [pr, linked.pr], tasks: [{ id: '3.1', done: true }, { id: '3.2', done: false }] };
  assert.equal(nextGroup({ ...input, merged: saved.merged }), 'BLOCKED');
  assert.equal(verify([live, other], 2).status, 'BLOCKED');
  const all = verify([prior, { ...prior, ...linked }], 2);
  assert.equal(nextGroup({ ...input, merged: all.merged }), 'NEXT');
  assert.throws(() => progress({ run, revision: 0, point: { ...stage, mode: 'before-merge' } }), /outside/);
  assert.equal(resume({ run, point: { ...stage, stage: 'done' }, revision: 2 }).status, 'DONE');
});

const config = { provider: 'codex', model: 'test-model', reasoning: 'high' };
const initial = { ...point, group: 1, stage: 'implementation', round: 0, fixRounds: 0, prs: [] };
function input({ run, revision, point }, role, patch = {}) {
  const { group, round, planVersion } = point;
  return { run, revision, point, group, round, planVersion, role, op: 'route', ...config, ...patch };
}

test('one run, two linked PRs, three reviews, NEXT and a fourth full review with fresh threads', t => {
  const ctx = fixture(t);
  let state = progress({ ...ctx, point: initial, revision: 0 });
  const step = patch => {
    state = progress({ ...ctx, revision: state.revision, point: { ...state.point, ...patch } });
  };
  const assign = (role, patch = {}) => {
    const request = { ...input(state, role, patch), ...ctx };
    const result = thread(request);
    state = resume(ctx);
    assert.equal(state.revision, result.revision);
    return result;
  };
  const spawn = (role, id) => {
    assert.equal(assign(role).status, 'SPAWN');
    assert.equal(assign(role, { op: 'bind', thread: id }).status, 'BOUND');
  };
  spawn('worker', 'thr_w1');
  const linked = [target, { ...target, pr: 'example/home#9' }];
  for (const round of [1, 2, 3]) {
    step({ stage: 'review', round, prs: linked });
    if (round === 1) spawn('reviewer', 'thr_r1');
    assert.equal(assign('reviewer').thread, 'thr_r1');
    spawn('validator', 'thr_check' + round);
    assert.equal(assign('validator').status, 'TELL');
    if (round < 3) {
      step({ stage: 'fix', fixRounds: round });
      assert.equal(assign('worker').thread, 'thr_w1');
    }
  }
  const prs = linked.map(row => ({ ...row, mergeCommit: 'f'.repeat(40) }));
  step({ stage: 'next', prs });
  const current = prs.map(row => ({ ...live, ...row, state: 'MERGED', onMain: true }));
  const all = resume({ ...ctx, revision: state.revision, current });
  assert.equal(nextGroup({ ...all.point, prs: linked.map(row => row.pr), merged: all.merged,
    tasks: [{ id: '3.1', done: true }, { id: '3.2', done: false }] }), 'NEXT');
  assert.throws(() => assign('worker'), /scope/);
  step({ stage: 'implementation', group: 2, selected: ['3.2'], prs: [], fixRounds: 0 });
  assert.deepEqual(resume(ctx).point.threads.active, {});
  assert.equal(assign('worker').status, 'SPAWN');
  assert.throws(() => assign('worker', { op: 'bind', thread: 'thr_w1' }), /spawn id/);
  assign('worker', { op: 'bind', thread: 'thr_w2' });
  step({ stage: 'review', round: 4, prs: [{ ...target, pr: 'example/app#44' }] });
  const plan = selection({ round: state.point.round, object: 'app/44', applicable: ['tests', 'spec'] });
  assert.deepEqual(plan.queue, ['spec', 'tests']);
  spawn('reviewer', 'thr_r2');
  assert.equal(assign('reviewer').thread, 'thr_r2');
  assert.throws(() => assign('reviewer', { op: 'verify', thread: 'thr_r1' }), /result thread/);
  assert.throws(() => assign('reviewer', { group: 1 }), /scope/);
  assert.throws(() => step({ group: 1 }), /Stale/);
  assert.equal(assign('reviewer', { op: 'verify', thread: 'thr_r2' }).status, 'MATCH');
});

test('without artifacts the coordinator carries history through publication, pause and group handoff', () => {
  const start = { ...initial, mode: 'pause', stage: 'review', round: 1, prs: [target] };
  let saved = progress({ run, point: start, revision: 0 });
  saved = thread(input(saved, 'reviewer'));
  saved = thread(input(saved, 'reviewer', { op: 'bind', thread: 'thr_old' }));
  const write = publication({ run, ...start, ...target, author, key: 'summary', body: 'OK' });
  saved = progress({ ...saved, point: { ...saved.point, stage: 'publication',
    prs: [{ ...target, publications: [write] }] } });
  assert.equal(thread(input(saved, 'reviewer')).thread, 'thr_old');
  const next = { ...initial, group: 2, mode: 'pause', round: 1, selected: ['3.2'] };
  assert.throws(() => progress({ ...saved, point: { ...next, threads: saved.point.threads } }), /transition/);
  const mergeCommit = 'd'.repeat(40);
  saved = progress({ ...saved, point: { ...saved.point, stage: 'next', prs: [{ ...target, mergeCommit }] } });
  const current = [{ ...live, state: 'MERGED', onMain: true, mergeCommit }];
  const paused = resume({ ...saved, current });
  saved = progress({ ...paused, point: { ...next, threads: paused.point.threads } });
  const restored = resume({ ...saved, current: [] });
  assert.equal(restored.point.group, 2);
  assert.deepEqual(restored.point.threads.retired, ['thr_old']);
  const fresh = thread(input(restored, 'worker'));
  assert.equal(fresh.status, 'SPAWN');
  assert.throws(() => thread(input(fresh, 'worker', { op: 'bind', thread: 'thr_old' })), /spawn id/);
});

test('unconfirmed spawn survives CLI recovery, stale revisions and duplicate role ids cannot bind', t => {
  const ctx = fixture(t);
  const first = progress({ ...ctx, point: { ...initial, stage: 'review', round: 1 }, revision: 0 });
  const route = { ...ctx, ...input(first, 'spec'), action: 'thread' };
  const reserved = cli(route);
  assert.equal(reserved.status, 'SPAWN');
  assert.throws(() => thread(route), /revision/);
  const again = { ...route, revision: reserved.revision };
  assert.equal(cli(again).status, 'VERIFY');
  assert.throws(() => progress({ ...again, point: { ...first.point, round: 2 } }), /Unconfirmed/);
  const bound = cli({ ...again, op: 'bind', thread: 'thr_spec' });
  const restored = cli({ ...again, revision: bound.revision });
  assert.equal(restored.status, 'TELL');
  assert.equal(restored.thread, 'thr_spec');
  const other = { ...again, revision: bound.revision, role: 'tests' };
  const pending = thread(other);
  assert.throws(() => thread({ ...other, revision: pending.revision, op: 'bind', thread: 'thr_spec' }), /spawn id/);
});

test('standalone review without artifacts keeps Reviewer through REPLAN, rotates directions and Validator', () => {
  const point = { ...initial, stage: 'review', mode: 'review', selected: [], round: 1 };
  let saved = progress({ run, point, revision: 0 });
  for (const role of ['reviewer', 'validator', 'tests']) {
    saved = thread(input(saved, role));
    saved = thread(input(saved, role, { op: 'bind', thread: 'thr_' + role }));
  }
  assert.throws(() => thread(input(saved, 'worker')), /scope/);
  saved = progress({ ...saved, point: { ...saved.point, planVersion: 1 } });
  saved = resume({ ...saved, current: [] });
  assert.equal(thread(input(saved, 'reviewer')).thread, 'thr_reviewer');
  assert.throws(() => thread(input(saved, 'reviewer', { op: 'verify', planVersion: 0, thread: 'thr_reviewer' })), /scope/);
  for (const role of ['validator', 'tests']) assert.equal(thread(input(saved, role)).status, 'SPAWN');
  const replacement = thread(input(saved, 'reviewer', { reasoning: 'medium' }));
  assert.equal(replacement.status, 'SPAWN');
  assert.throws(() => thread(input(replacement, 'reviewer', { op: 'bind', thread: 'thr_reviewer' })), /spawn id/);
  assert.throws(() => progress({ run, revision: saved.revision, point }), /history/);
  assert.throws(() => thread(input(saved, 'reviewer', { run: run + 1 })), /scope/);
});
