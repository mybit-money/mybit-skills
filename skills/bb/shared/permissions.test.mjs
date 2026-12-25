import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The CLI reads project identity and storage only from bb's environment.
function profile(t) {
  const root = mkdtempSync(join(tmpdir(), 'bb-v4-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'registry.git');
  execFileSync('git', ['init', '--bare', '-q', repo]);
  const env = { ...process.env, BB_DATA_DIR: root, BB_THREAD_ID: 'thr_demo', BB_PROJECT_ID: 'proj_one',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const config = { artifacts: { enabled: true }, archive: { enabled: true, repo }, metrics: { enabled: false } };
  function cli(input, overrides = {}) {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, 'operation.mjs')], {
      env: { ...env, ...overrides }, encoding: 'utf8', input: JSON.stringify({ config, ...input })
    });
    if (r.status !== 0) throw Error(r.stderr);
    return JSON.parse(r.stdout);
  }
  const reference = '@thread:thr_demo#msg=42';
  const permission = (op, ref = reference) => cli({ action: 'permission', op, reference: ref });
  const start = run => {
    const manifest = cli({ action: 'start', change: 'demo', run, thread: 'thr_demo' });
    const request = { action: 'consent', manifest, run, repo, reference };
    const consent = (decision, extra = {}) => cli({ ...request, decision, ...extra });
    const reserve = (round = 1) => cli({ action: 'reserve', manifest, round: {
      run, stage: 'review', round, findings: [{ key: 'g1.item' + round, verdict: 'confirmed', primary: 'SPEC' }]
    } });
    return { manifest, consent, reserve, request };
  };
  return { cli, start, permission, repo, root };
}

test('one project grant covers new runs and threads, closing a run never closes the grant', t => {
  const { start, permission, cli } = profile(t);
  assert.equal(permission('status').allowed, false);
  const grant = permission('grant');
  assert.equal(grant.allowed, true);
  assert.deepEqual(permission('grant'), grant);
  const first = start(1);
  assert.equal(first.consent('project').record.issuance, grant.record.issuance);
  assert.equal(first.reserve().scope, 'archive');
  first.consent('closed');
  assert.equal(first.reserve().reason, 'REGISTRY_CONSENT_REQUIRED');
  assert.equal(JSON.parse(readFileSync(first.manifest)).registryHistory.at(-1).reference, grant.record.reference);
  const second = start(2);
  const other = { BB_THREAD_ID: 'thr_other' };
  assert.equal(cli({ ...second.request, decision: 'project' }, other).allowed, true);
  assert.equal(second.reserve().ids['g1.item1'], 'SPEC-0002');
  assert.throws(() => cli({ action: 'sync', manifest: second.manifest, files: [{}] }), /file approval/);
  assert.throws(() => second.consent(null, { repo: 'other' }), /Wrong registry/);
});

test('revocation survives re-grant, blocked and one-time decisions cannot inherit silently', t => {
  const { start, permission, repo } = profile(t);
  const first = start(1);
  first.consent('granted');
  assert.equal(permission('status').allowed, false);
  assert.equal(start(2).reserve().reason, 'REGISTRY_CONSENT_REQUIRED');
  permission('grant');
  const a = start(3);
  a.consent('project');
  const old = a.reserve().commit;
  permission('revoke', '@thread:thr_demo#msg=46');
  assert.throws(() => permission('grant', '@thread:thr_demo#msg=46'), /new owner decision/);
  assert.equal(a.reserve(2).reason, 'REGISTRY_CONSENT_REQUIRED');
  permission('grant', '@thread:thr_demo#msg=51');
  assert.equal(a.consent().allowed, false);
  assert.throws(() => a.consent('project'), /Cannot inherit/);
  assert.equal(a.reserve(2).reason, 'REGISTRY_CONSENT_REQUIRED');
  const b = start(4);
  b.consent('project');
  b.consent('blocked');
  assert.throws(() => b.consent('project'), /Cannot inherit/);
  assert.equal(b.reserve().publication, 'PENDING');
  assert.equal(execFileSync('git', ['rev-parse', 'data'], { cwd: repo, encoding: 'utf8' }).trim(), old);
});

test('no response keeps local IDs stable, including after a later project grant', t => {
  const { start, permission, repo, cli, root } = profile(t);
  const a = start(1);
  assert.equal(a.consent('local', { reference: 'no-response' }).allowed, false);
  const local = a.reserve();
  assert.equal(local.scope, 'local');
  assert.equal(local.ids['g1.item1'], 'LOCAL-SPEC-0001');
  assert.equal(existsSync(join(root, 'mybit', 'permissions')), false);
  permission('grant');
  assert.deepEqual(a.reserve().ids, local.ids);
  assert.equal(a.reserve(2).ids['g1.item2'], 'LOCAL-SPEC-0002');
  assert.throws(() => a.consent('granted'), /locked/);
  assert.throws(() => a.consent('project'), /locked/);
  assert.equal(JSON.parse(readFileSync(a.manifest)).ids['g1.item1'], local.ids['g1.item1']);
  assert.equal(cli({ action: 'sync', manifest: a.manifest, filesApproved: true, files: [{}] }).sync, 'OFF');
  assert.equal(existsSync(join(repo, 'refs', 'heads', 'data')), false);
  const b = start(2);
  b.consent('project');
  assert.throws(() => b.consent('local'), /switch/);
});

test('bad references, other projects and changed scopes give no registry access', t => {
  const { start, permission, cli, root } = profile(t);
  assert.throws(() => permission('grant', 'timeout'), /explicit owner/);
  assert.throws(() => permission('grant', '@thread:thr_other#msg=1'), /explicit owner/);
  const grant = permission('grant');
  const a = start(1);
  a.consent('project');
  const other = { BB_PROJECT_ID: 'proj_two' };
  assert.equal(cli({ action: 'permission', project: 'proj_one' }, other).allowed, false);
  assert.throws(() => cli(a.request, other), /project/);
  assert.throws(() => cli({ action: 'permission' }, { BB_PROJECT_ID: '' }), /Missing BB/);
  const path = join(root, 'mybit', 'permissions', 'proj_one.json');
  for (const data of ['bad JSON', JSON.stringify({ ...grant.record, scope: 'different' })]) {
    writeFileSync(path, data);
    assert.equal(permission('status').allowed, false);
    assert.equal(a.reserve().publication, 'PENDING');
  }
});
