import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';

const order = 'SPEC CORR SEC TEST PERF STD LEAN UIX VAL REV WRK OWN'.split(' ');
const hash = data => createHash('sha256').update(data).digest('hex');

export function allocate(state, { run, stage, round, candidates }) {
  const batch = candidates.map(({ key, sources, primary }) => {
    if (!/^[\w.-]+$/.test(key) || !sources.length || sources.some(source => !order.includes(source))) {
      throw Error('Invalid candidate');
    }
    const prefix = primary ?? order.find(source => sources.includes(source));
    if (!sources.includes(prefix)) throw Error('Unknown source');
    return [key, prefix];
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (new Set(batch.map(([key]) => key)).size !== batch.length) throw Error('Duplicate key');
  const operation = hash(JSON.stringify([run, stage, round, batch]));
  if (state.operations[operation]) return state.operations[operation];
  const ids = new Map();
  for (const [key, prefix] of batch) {
    const identity = hash(JSON.stringify([run, key]));
    if (!state.keys[identity]) {
      const next = (state.counters[prefix] ?? 0) + 1;
      if (!Number.isSafeInteger(next) || next < 1) throw Error('Invalid counter');
      state.counters[prefix] = next;
      state.keys[identity] = prefix + '-' + String(next).padStart(4, '0');
    }
    ids.set(key, state.keys[identity]);
  }
  state.operations[operation] = Object.fromEntries(ids);
  return state.operations[operation];
}

// Dedicated local bare repository. Build a new tree without touching a checkout.
export function syncLocal(repo, settings, request, files = []) {
  if (!settings.sync) return { sync: 'OFF' };
  if (!settings.local) throw Error('Missing local artifacts');
  if (!isAbsolute(repo) || !existsSync(repo) || !statSync(repo).isDirectory()) return { sync: 'PENDING' };
  const temp = mkdtempSync(join(tmpdir(), 'bb-index-'));
  const git = (args, input) => execFileSync('git', ['--git-dir', repo, ...args], {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_INDEX_FILE: join(temp, 'index') },
  }).trim();
  const ref = 'refs/heads/data';
  try {
    if (git(['rev-parse', '--is-bare-repository']) !== 'true') throw Error('Expected bare repo');
    for (let attempt = 0; attempt < 5; attempt++) {
      const old = git(['for-each-ref', '--format=%(objectname)', ref]);
      const statePath = 'state/counters.json';
      const state = old ? JSON.parse(git(['show', old + ':' + statePath])) :
        { counters: {}, keys: {}, operations: {} };
      const ids = request ? allocate(state, request) : {};
      git(old ? ['read-tree', old] : ['read-tree', '--empty']);
      function put(path, content) {
        const blob = git(['hash-object', '-w', '--stdin'], content);
        git(['update-index', '--add', '--cacheinfo', '100644', blob, path]);
      }
      put(statePath, JSON.stringify(state));
      for (const { path, content, reviewedSha256, kind } of files) {
        if (!/^runs\/(?:[\w-][\w.-]*\/)+[\w-][\w.-]*\.(md|json|yaml)$/.test(path) ||
            hash(content) !== reviewedSha256 || !settings.history && (kind === 'metrics' || /_metrics/.test(path))) {
          throw Error('Unapproved artifact');
        }
        put(path, content);
      }
      const tree = git(['write-tree']);
      if (old && tree === git(['rev-parse', old + '^{tree}'])) return { sync: 'SYNCED', ids, commit: old };
      const commit = git(['commit-tree', tree, ...(old ? ['-p', old] : []), '-m', 'Record review checkpoint']);
      try {
        git(['update-ref', ref, commit, old || '0'.repeat(commit.length)]);
        return { sync: 'SYNCED', ids, commit };
      } catch {
        if (git(['for-each-ref', '--format=%(objectname)', ref]) === old) break;
      }
    }
  } catch {
    return { sync: 'FAILED' };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return { sync: 'FAILED' };
}
