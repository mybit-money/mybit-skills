import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

// Bump the scope if the destination, operation or registration fields change.
export const registryScope = 'mybit-money/mybit-review:data:registry-v1';
export const dataDir = process.env.BB_DATA_DIR || join(homedir(), '.bb');

export function projectId() {
  const project = process.env.BB_PROJECT_ID;
  if (!/^proj_[a-zA-Z0-9_-]+$/.test(project) || !isAbsolute(dataDir))
    throw Error('Missing BB project or data directory');
  return project;
}

export function replace(path, state) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}

const message = /^@thread:(thr_[\w-]+)#msg=[1-9]\d*$/;

// Neither the project nor the permission store is selected by a checkout or stdin.
export function permission({ op = 'status', reference }) {
  const project = projectId();
  const dir = join(dataDir, 'mybit', 'permissions');
  const path = join(dir, project + '.json');
  if (op === 'grant' || op === 'revoke') {
    const source = message.exec(reference);
    if (typeof reference !== 'string' || !source || source[1] !== process.env.BB_THREAD_ID)
      throw Error('Expected an explicit owner message in this thread');
    const previous = permission({});
    const decision = op === 'grant' ? 'granted' : 'revoked';
    if (previous.record?.decision === decision) return previous;
    if (previous.record?.reference === reference) throw Error('Expected a new owner decision');
    const record = { project, scope: registryScope, decision,
      issuance: randomUUID(), reference, at: new Date().toISOString() };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    replace(path, record);
  } else if (op !== 'status') throw Error('Unknown permission action');
  let record;
  try {
    record = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { project, allowed: false, reason: 'MISSING' };
    return { project, allowed: false, reason: 'UNREADABLE' };
  }
  if (record?.project !== project || record.scope !== registryScope || !message.test(record.reference) ||
      !/^[a-f0-9-]{36}$/.test(record.issuance) || !Number.isFinite(Date.parse(record.at)) ||
      !['granted', 'revoked'].includes(record.decision))
    return { project, allowed: false, reason: 'INVALID' };
  return { project, allowed: record.decision === 'granted', record };
}
