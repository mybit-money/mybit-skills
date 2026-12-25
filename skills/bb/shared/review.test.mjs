import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRun, record, policy, checkpoint } from './runs.mjs';
import { reserve, syncLocal } from './archive.mjs';
import { plan, statistics, experiment, notice, logSummary } from './review.mjs';

test('notification and log summaries retain blockers and evidence without raw output', () => {
  const input = { status: 'BLOCKED', stage: 'review', role: 'spec', head: 'a', reference: 'thr_example/12',
    coverage: 'x'.repeat(1000), blockers: ['missing test'] };
  assert.equal(notice(input).length, 600);
  assert.match(notice(input), /thr_example\/12\nmissing test/);
  assert.ok(notice({ ...input, blockers: ['b'.repeat(700)] }).includes('b'.repeat(700)));
  const result = logSummary({ exitCode: 1, errors: ['fail'], skipped: ['slow'], raw: 'PRIVATE', log: 'file' });
  assert.deepEqual(result.errors, ['fail']);
  assert.deepEqual(result.skipped, ['slow']);
  assert.equal(result.log, 'file');
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
});
import { reconcile, publicationGate } from './findings.mjs';

test('delayed IDs link closed rounds, duplicates, carryovers, regressions and legacy references', () => {
  const item = { key: 'a', open: true, disposition: 'required' };
  const rounds = [
    { findings: [item, { key: 'd', duplicateOf: 'a' }], resolutions: [{ key: 'a', resolution: 'fixed' }] },
    { findings: [item, { key: 'b', regressionOf: 'a' },
      { key: 'old', id: 'R1', repo: 'sample', pr: 1, url: 'local-reference' }],
      publications: [{ key: 'a' }] },
  ];
  const [first, second] = reconcile(rounds, { a: 'TEST-0001', b: 'TEST-0002' });
  assert.equal(first.findings[1].id, first.resolutions[0].id);
  assert.equal(second.publications[0].id, first.resolutions[0].id);
  assert.equal(second.findings[1].cause, 'TEST-0001');
  assert.equal(second.findings[2].id, 'R1');
  assert.deepEqual(first.missing, []);
  assert.deepEqual(second.missing, ['a']);
});

test('publication gate requires coverage, current SHA and validation', () => {
  const current = { base: 'a', head: 'b' };
  const input = { ...current, current, expected: ['spec'], reports: [{ ...current, role: 'spec', status: 'DONE' }] };
  assert.equal(publicationGate(input), 'READY');
  assert.equal(publicationGate({ ...input, reports: [] }), 'BLOCKED');
  assert.equal(publicationGate({ ...input, expected: [] }), 'BLOCKED');
  assert.equal(publicationGate({ ...input, newFindings: ['candidate'] }), 'VALIDATE');
  assert.equal(publicationGate({ ...input, head: 'c' }), 'REPLAN');
  assert.equal(publicationGate({ ...input, base: 'c', shifts: 1 }), 'BLOCKED');
});

test('one prior ID links the original, duplicates and replies without turning fresh IDs into carryovers', () => {
  const row = { key: 'carry', primary: 'CORR', verdict: 'confirmed', disposition: 'required' };
  const id = 'CORR-0021';
  for (const prior of [{ id, history: 'carryover' }, { previousId: id }]) {
    const [round] = reconcile([{
      round: 2, findings: [{ ...row, ...prior }, { key: 'dup', duplicateOf: 'carry' },
        { ...row, key: 'new', id: 'CORR-0022' }],
      resolutions: [{ key: 'carry' }], publications: [{ key: 'dup' }],
    }]);
    assert.equal(round.findings[0].previousId, id);
    for (const item of [round.findings[0], round.findings[1], ...round.resolutions, ...round.publications])
      assert.equal(item.id, id);
    const report = statistics([], [{ round: 2, start: 0, end: 1 }], [], {}, [], { maps: [round] });
    assert.deepEqual(report.breakdown[2].findings.CORR.required, { count: 2, carried: 1, fresh: 1 });
  }
  assert.throws(() => reconcile([{ findings: [{ ...row, id, previousId: 'CORR-0099' }] }]), /Conflicting/);
  assert.throws(() => reconcile([{ findings: [{ ...row, previousId: 'R1' }] }]), /Legacy/);
  const [first, next] = reconcile([{ findings: [row] }, { findings: [row] }], { carry: id });
  assert.equal(first.findings[0].previousId, undefined);
  assert.equal(next.findings[0].previousId, id);
});

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'bb-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('reserve uses distinct prefixes, resolves duplicates and keeps legacy URLs', t => {
  const registry = join(workspace(t), 'ids.git');
  execFileSync('git', ['init', '--bare', '-q', registry]);
  execFileSync('git', ['--git-dir', registry, 'config', 'user.name', 'Local test']);
  execFileSync('git', ['--git-dir', registry, 'config', 'user.email', 'local@example.invalid']);
  const round = { run: 'run', stage: '3.13', round: 2, byKey: {}, publicationList: [{ key: 'one' }],
    findings: [{ key: 'one', primary: 'CORR', verdict: 'confirmed' },
      { key: 'duplicate', duplicateOf: 'one' },
      { key: 'old', repo: 'app', pr: 1, id: 'R1', previousUrl: 'link' }] };
  const first = reserve(registry, { sync: true }, round);
  assert.equal(first.round.byKey.duplicate.id, 'CORR-0001');
  assert.equal(first.round.publicationList[0].id, 'CORR-0001');
  assert.equal(first.round.byKey.old.url, 'link');
  assert.equal(reserve(registry, { sync: true }, round).commit, first.commit);
  assert.equal(reserve(null, { sync: false }, round, registry).ids.one, 'LOCAL-CORR-0001');
  assert.equal(reserve(null, { sync: true }, round).publication, 'PENDING');
});

test('estimates use supplied rates, count cache once and preserve unknown line counts', () => {
  const turn = { start: 0, end: 1, provider: 'codex', model: 'test', stage: 'fix',
    tokens: { inputTokens: 100, cachedInputTokens: 60, outputTokens: 10, reasoningOutputTokens: 5 } };
  const rates = { 'codex/test': { input: 2, cached: 1, output: 3, source: 'fixture', asOf: '2026-01-01' } };
  const result = statistics([], [turn], [], rates, [{ repo: 'app', round: 1, category: 'code', additions: 2 }]);
  assert.equal(result.estimated.cost.usd, 170 / 1e6);
  assert.equal(result.estimated.usdPerRequired, null);
  assert.equal(result.calculated.complexity['app/1/code'].deletions, null);
  assert.equal(statistics([], [turn]).estimated.cost, null);
});

test('parallel coordinators reserve distinct batches in one data branch', async t => {
  const repo = join(workspace(t), 'parallel');
  execFileSync('git', ['init', '--bare', '-q', repo]);
  execFileSync('git', ['--git-dir', repo, 'config', 'user.name', 'Local test']);
  execFileSync('git', ['--git-dir', repo, 'config', 'user.email', 'local@example.invalid']);
  const reserve = run => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { syncLocal } from './archive.mjs';
      import { readFileSync } from 'node:fs';
      const { repo, run } = JSON.parse(readFileSync(0, 'utf8'));
      console.log(JSON.stringify(syncLocal(repo, { local: true, sync: true }, {
        run, stage: 'a', round: 1, candidates: [{ key: 'one', sources: ['TEST'] }]
      })));
    `], { cwd: import.meta.dirname });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => code ? reject(Error('Reservation failed')) : resolve(output));
    child.stdin.end(JSON.stringify({ repo, run }));
  });
  const results = await Promise.all([reserve(1), reserve(2)]);
  assert.deepEqual(results.map(row => JSON.parse(row).ids.one).sort(), ['TEST-0001', 'TEST-0002']);
});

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
    assert.match(start(), /19700101030000_test_long_123_02/);
    const input = { kind: 'metrics', content: {}, stages: [{ start: 0, name: 'review-01' }] };
    assert.equal(!!record(manifest, input, 1), (mask & 3) === 3);
    const report = { ...input, kind: 'report', role: 'spec', content: 'ok' };
    const summary = { ...report, content: '100 токенов\n{"totalTokens":100,"idleMs":5,"failedTurns":1}' };
    if (config.metrics.enabled) assert.match(record(manifest, summary, 10000), /_spec.md$/);
    else assert.throws(() => record(manifest, summary));
    if ((mask & 3) !== 3) {
      assert.throws(() => record(manifest, { kind: 'state', content: { totalTokens: 10 } }));
    }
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
  const report = content => syncLocal(repo, { ...settings, measure: true }, request,
    [{ ...file, kind: 'report', content, reviewedSha256: createHash('sha256').update(content).digest('hex') }]);
  assert.equal(report('100 токенов').sync, 'SYNCED');
  assert.equal(report('# Report\n{"type":"turn","totalTokens":100}').sync, 'FAILED');
  assert.equal(report('# Report\n{"weekly":{}}').sync, 'FAILED');
});

test('repeat coverage, history fallback and placeholder decisions', () => {
  const input = { applicable: ['tests'], previous: { reliable: true, ancestor: true, baseChanged: false },
    findings: [{ open: true, disposition: 'required', directions: ['correctness'] },
      { open: true, disposition: 'recommended', directions: ['lean'] }] };
  assert.deepEqual(plan(input), ['correctness']);
  assert.deepEqual(plan({ ...input, contract: true, authorization: true, ui: true }),
    ['security', 'correctness', 'spec', 'ui']);
  assert.deepEqual(plan({ ...input, previous: { ...input.previous, baseChanged: true } }), ['tests']);
  assert.deepEqual(plan({ ...input, previous: { ...input.previous, ancestor: false } }), ['tests']);
  assert.deepEqual(plan({ ...input, previous: { ...input.previous, reliable: false } }), ['tests']);
  assert.deepEqual(plan({ ...input, findings: input.findings.map(row => ({ ...row, duplicate: true })) }), []);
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
});

test('checkpoint preserves verdict, resolutions and IDs through archive outage', t => {
  const root = workspace(t);
  const config = { artifacts: { enabled: true }, archive: { enabled: true } };
  const manifest = startRun(root, { config, thread: 'thr_abc', change: 'test' });
  const file = record(manifest, { kind: 'resolutions', content: [{ key: 'a', resolution: 'fixed' }] });
  checkpoint(manifest, { verdict: 'CLEAN' }, () => ({ sync: 'FAILED' }));
  assert.equal(JSON.parse(readFileSync(manifest)).sync, 'FAILED');
  checkpoint(manifest, {}, () => ({ sync: 'SYNCED', ids: { a: 'SPEC-0001' } }));
  const state = JSON.parse(readFileSync(manifest));
  assert.equal(state.verdict, 'CLEAN');
  assert.equal(state.publication, 'PENDING');
  assert.equal(state.ids.a, 'SPEC-0001');
  assert.equal(state.files[0].path, file);
});
