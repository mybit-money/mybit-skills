import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRun, record, policy } from './runs.mjs';
import { syncLocal } from './archive.mjs';
import { plan, statistics, experiment } from './review.mjs';

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'bb-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('all flag combinations, V1 and collisions without git', t => {
  const root = workspace(t);
  assert.equal(policy({}).sync, false);
  for (let mask = 0; mask < 16; mask++) {
    const config = { metrics: { enabled: !!(mask & 1), save_history: !!(mask & 2) },
      artifacts: { enabled: !!(mask & 4) }, archive: { enabled: !!(mask & 8) } };
    const dir = join(root, String(mask));
    const start = () => startRun(dir, { config, thread: 'thr_long_123', change: 'test', time: 0 });
    if (config.archive.enabled && !config.artifacts.enabled) {
      assert.throws(start);
      assert.equal(existsSync(dir), false);
      continue;
    }
    const manifest = start();
    if (!config.artifacts.enabled) {
      assert.equal(manifest, null);
      assert.equal(existsSync(dir), false);
      continue;
    }
    assert.match(start(), /19700101030000_long_123_test_02/);
    const input = { kind: 'metrics', content: {}, stages: [{ start: 0, name: 'review-01' }] };
    assert.equal(!!record(manifest, input, 1), (mask & 3) === 3);
    const report = { ...input, kind: 'report', role: 'spec', content: 'ok' };
    record(manifest, report, 2);
    assert.match(record(manifest, report, 2), /_spec_02.md$/);
    const state = JSON.parse(readFileSync(manifest));
    assert.equal(state.thread, 'thr_long_123');
    assert.equal(state.files.at(-1).created, '1970-01-01T03:00:00.002+03:00');
  }
});

test('local archive retry, split, carryover, regression and reviewed files', t => {
  const repo = join(workspace(t), 'archive');
  const settings = { local: true, sync: true, history: false };
  const request = { run: 1, stage: 'a', round: 1, candidates: [
    { key: 'a', sources: ['SEC', 'SPEC'] }, { key: 'b', sources: ['SEC'] }] };
  assert.equal(syncLocal(null, policy({})).sync, 'OFF');
  assert.equal(syncLocal(repo, settings, request).sync, 'PENDING');
  execFileSync('git', ['init', '--bare', '-q', repo]);
  const git = (...args) => execFileSync('git', ['--git-dir', repo, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Local test');
  git('config', 'user.email', 'local@example.invalid');
  const file = { path: 'runs/test/report.md', content: 'checked' };
  assert.equal(syncLocal(repo, settings, request, [file]).sync, 'FAILED');
  file.reviewedSha256 = createHash('sha256').update(file.content).digest('hex');
  const first = syncLocal(repo, settings, request, [file]);
  assert.equal(first.sync, 'SYNCED');
  assert.equal(git('show', 'data:' + file.path), 'checked');
  assert.deepEqual(first.ids, { a: 'SPEC-0001', b: 'SEC-0001' });
  assert.deepEqual(syncLocal(repo, settings, request), first);
  request.round++;
  request.candidates.push({ key: 'regression', sources: ['SEC'] });
  assert.deepEqual(syncLocal(repo, settings, request).ids, { ...first.ids, regression: 'SEC-0002' });
  assert.equal(syncLocal(repo, settings, request, [{ ...file, kind: 'metrics' }]).sync, 'FAILED');
});

test('repeat coverage, history fallback and placeholder decisions', () => {
  const input = { applicable: ['tests'], previous: { reliable: true, ancestor: true },
    findings: [{ open: true, disposition: 'required', directions: ['correctness'] },
      { open: true, disposition: 'recommended', directions: ['lean'] }] };
  assert.deepEqual(plan(input), ['correctness']);
  assert.deepEqual(plan({ ...input, contract: true, authorization: true, ui: true }),
    ['correctness', 'spec', 'security', 'ui']);
  assert.deepEqual(plan({ ...input, previous: { ...input.previous, baseChanged: true } }), ['tests']);
  assert.equal(experiment().status, 'BLOCKED');
});

test('overlapping intervals, duplicates, repeat reads and unknown usage', () => {
  const finding = { key: 'a', roles: ['spec', 'tests'], disposition: 'required', verdict: 'confirmed' };
  const turn = { start: 0, end: 5, tokens: { totalTokens: 10, cachedInputTokens: 4 } };
  const read = { file: 'a', version: 'v', range: '1-4', bytes: 42 };
  const result = statistics([finding, finding], [turn, { ...turn, start: 3, end: 8 }], [read, read]).calculated;
  assert.equal(result.unionMs, 8);
  assert.equal(result.overlap['spec/tests'], 1);
  assert.equal(result.tokensPerRequired, 20);
  assert.equal(result.repeatedReads, 1);
  assert.equal(statistics([], []).calculated.tokensPerRequired, null);
})
