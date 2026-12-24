import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { startRun } from './runs.mjs';
import { progress, publication, resume } from './recovery.mjs';
import { nextGroup } from './group.mjs';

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
