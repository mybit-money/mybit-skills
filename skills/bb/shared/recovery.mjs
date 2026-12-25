import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readRun, record } from './runs.mjs';
import { advanceThreads, checkThreads, route } from './threads.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const normalize = text => text.replaceAll('\r\n', '\n').trimEnd();
const sha = value => /^[a-f0-9]{40}$/.test(value);
const name = value => typeof value === 'string' && value.trim().length > 0;
const prName = /^[\w.-]+\/[\w.-]+#[1-9]\d*$/;
const github = pr => 'https://github.com/' + pr.replace('#', '/pull/');
const number = n => Number.isSafeInteger(n) && n >= 0;

function marker(run, point, target, key) {
  const identity = [run, point.group, point.round, point.planVersion, target.pr, target.base, target.head, key];
  return '<!-- bb-review:' + digest(JSON.stringify(identity)) + ' -->';
}

// Keep the full comment in the review draft only. Match its final text and author after an interruption.
export function publication({ run, group, round, planVersion, pr, base, head, key, author, body }) {
  if (!run || !number(group) || !number(round) || !number(planVersion) || !prName.test(pr) ||
      !sha(base) || !sha(head) || !name(key) || !name(author) || !name(body) || body.includes('<!-- bb-review:'))
    throw Error('Incomplete publication intent');
  const tag = marker(run, { group, round, planVersion }, { pr, base, head }, key);
  return { key, author, tag, hash: digest(normalize(body) + '\n\n' + tag) };
}

function check(run, point) {
  if (!run || !point || !['auto', 'once', 'pause', 'before-merge', 'review'].includes(point.mode) ||
      !['implementation', 'review', 'fix', 'publication', 'debt', 'merge', 'next', 'done'].includes(point.stage) ||
      !number(point.group) || !point.group || !number(point.round) || ![0, 1].includes(point.planVersion) ||
      !number(point.fixRounds) || !Array.isArray(point.selected) || !point.selected.every(name) ||
      !Array.isArray(point.refs) || !point.refs.every(name) || !Array.isArray(point.prs) ||
      new Set(point.prs.map(row => row.pr)).size !== point.prs.length)
    throw Error('Incomplete recovery point');
  checkThreads(run, point);
  if (['merge', 'next'].includes(point.stage) && (!point.prs.length || ['review', 'before-merge'].includes(point.mode)))
    throw Error('Merge outside selected mode');
  if (point.stage === 'publication' && !point.prs.some(row => row.publications?.length))
    throw Error('Missing publication plan');
  for (const row of point.prs) {
    if (!prName.test(row.pr) || !sha(row.base) || !sha(row.head) || (row.mergeCommit && !sha(row.mergeCommit)))
      throw Error('Invalid PR snapshot');
    const seen = new Set();
    for (const item of row.publications ?? []) {
      if (!name(item.key) || seen.has(item.key) || !name(item.author) || !/^[a-f0-9]{64}$/.test(item.hash) ||
          item.tag !== marker(run, point, row, item.key)) throw Error('Inconsistent publication plan');
      seen.add(item.key);
    }
  }
}

function latest(manifest, run) {
  const state = readRun(manifest, run);
  const entry = state.files.findLast(f => f.kind === 'state' && f.status === 'recovery');
  if (!entry) return { revision: 0 };
  if (!/^\d{14}_state(?:_\d+)?\.json$/.test(entry.path)) throw Error('Invalid recovery path');
  const saved = JSON.parse(readFileSync(join(dirname(manifest), entry.path), 'utf8'));
  if (saved.run !== run || !number(saved.revision)) throw Error('Wrong checkpoint');
  return saved;
}

function save(manifest, run, revision, point) {
  check(run, point);
  const saved = { run, revision: revision + 1, point };
  if (manifest) record(manifest, { kind: 'state', status: 'recovery', content: saved });
  return saved;
}

// As with other artifacts only one coordinator writes. The revision rejects delayed results.
export function progress({ manifest, run, point, revision }) {
  const prior = manifest && latest(manifest, run);
  if (!number(revision) || (manifest && prior.revision !== revision))
    throw Error('Refresh recovery revision');
  if (prior?.point) check(run, prior.point);
  if (!manifest && revision && !point?.threads) {
    check(run, point);
    throw Error('Missing thread history');
  }
  const previous = manifest ? prior.point?.threads : revision ? point.threads : undefined;
  const threads = advanceThreads(run, previous, point);
  return save(manifest, run, revision, { ...point, threads });
}

export function thread(input) {
  const { manifest, run, revision } = input;
  const saved = manifest ? latest(manifest, run) : input;
  if (!number(revision) || revision !== saved.revision || !saved.point?.threads)
    throw Error('Refresh recovery revision and assignments');
  const point = structuredClone(saved.point);
  check(run, point);
  const status = route(point, input);
  const result = ['SPAWN', 'BOUND'].includes(status)
    ? save(manifest, run, revision, point) : { run, revision, point };
  // With artifacts the complete roster stays in the checkpoint, not in every tool response.
  return { status, thread: point.threads.active[input.role].thread,
    ...(manifest ? { revision: result.revision } : result) };
}

function reconcilePublications(row, live, missing) {
  if (!row.publications?.length) return;
  if (!Array.isArray(live.items) || !live.items.every(item =>
    name(item?.author) && name(item.body) && name(item.url))) return 'Incomplete publication history';
  for (const item of row.publications) {
    const hits = live.items.filter(x => x.body.includes(item.tag));
    if (!hits.length && !item.url) {
      missing.push({ pr: row.pr, key: item.key });
      continue;
    }
    const found = hits[0];
    if (hits.length !== 1 || found.author !== item.author || digest(normalize(found.body)) !== item.hash ||
        !found.url?.startsWith(github(row.pr) + '#') || (item.url && item.url !== found.url))
      return 'Conflicting publication evidence';
    item.url = found.url;
  }
}

// The coordinator supplies a fresh, paginated GitHub inventory. This operation never publishes or merges.
export function resume(input) {
  const { manifest, run, current } = input;
  const saved = manifest ? latest(manifest, run) : input;
  if (!saved.point) return { status: 'BLOCKED', reason: 'Missing recovery point' };
  const { revision, point } = saved;
  check(run, point);
  if (point.stage === 'done') return { status: 'DONE', run, revision, point };
  if (current === undefined) return { status: 'VERIFY', run, revision, point };
  const blocked = reason => ({ status: 'BLOCKED', reason });
  if (revision !== input.revision || !number(revision)) return blocked('Refresh recovery revision');
  if (!Array.isArray(current) || current.length !== point.prs.length) return blocked('Incomplete PR inventory');
  const updated = structuredClone(point);
  const missing = [], stale = [], merged = [];
  for (const row of updated.prs) {
    const live = current.find(x => x.pr === row.pr);
    if (live?.complete !== true || live.settled !== true) return blocked('Incomplete or unsettled operation');
    if (live.state === 'MERGED') {
      if (!['merge', 'next'].includes(point.stage) || live.head !== row.head ||
          !sha(live.mergeCommit) || live.onMain !== true || (row.mergeCommit && row.mergeCommit !== live.mergeCommit))
        return blocked('Unverified merge');
      row.mergeCommit = live.mergeCommit;
      merged.push(row.pr);
      continue;
    }
    if (row.mergeCommit || live.state !== 'OPEN' || !sha(live.base) || !sha(live.head))
      return blocked('Inconsistent PR state');
    if (row.base !== live.base || row.head !== live.head) {
      stale.push(row.pr);
      continue;
    }
    const error = reconcilePublications(row, live, missing);
    if (error) return blocked(error);
  }
  if (stale.length) return { status: 'REPLAN', stale, merged };
  if (missing.length && point.stage !== 'publication') return blocked('Missing publication before next step');
  if (point.stage === 'next' && merged.length !== point.prs.length) return blocked('Partial merge');
  const result = JSON.stringify(updated) === JSON.stringify(point) ? { run, revision, point }
    : progress({ manifest, run, point: updated, revision });
  return { ...result, status: missing.length ? 'MISSING' : 'RESUME', merged, missing };
}
