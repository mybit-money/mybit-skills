import { modes } from './schedule.mjs';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { permission, projectId, registryScope as scope, replace } from './permissions.mjs';
import { configSnapshot } from './metrics.mjs';

export function policy({ metrics = {}, artifacts = {}, archive = {} }) {
  const values = [metrics.enabled ?? true, metrics.save_history ?? true,
    artifacts.enabled ?? false, archive.enabled ?? false];
  if (values.some(value => typeof value !== 'boolean')) throw Error('Expected boolean flags');
  const [measure, history, local, sync] = values;
  if (sync && !local) throw Error('archive requires artifacts');
  return { measure, history: measure && history, local, sync };
}

function timestamp(time) {
  const iso = new Date(time + 10800000).toISOString().replace('Z', '+03:00');
  return { iso, prefix: iso.slice(0, 19).replace(/\D/g, '') };
}

function slug(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(value) ||
      value.endsWith('.')) throw Error('Invalid artifact name');
  return value;
}

function unique(parent, stem, extension, content) {
  for (let index = 1; ; index++) {
    const suffix = index === 1 ? '' : '_' + String(index).padStart(2, '0');
    const path = join(parent, stem + suffix + extension);
    try {
      if (extension) writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
      else mkdirSync(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

export function startRun(root, { config, thread, change, run, overrides, time = Date.now() }) {
  const settings = policy(config);
  const experiments = modes(config, overrides);
  if (!settings.local) return null;
  if (!/^thr_[a-zA-Z0-9_-]+$/.test(thread)) throw Error('Invalid thread');
  const { prefix, iso } = timestamp(time);
  const stem = [prefix, slug(change), slug(thread.slice(4))].join('_');
  const runs = join(root, 'runs');
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  const dir = unique(runs, stem, '');
  const manifest = join(dir, prefix + '_manifest.json');
  const state = { version: 2, run: run ?? stem, experiments, thread, change, created: iso, settings, files: [],
    project: process.env.BB_PROJECT_ID ? projectId() : undefined,
    registryRepo: settings.sync ? root : undefined,
    verdict: 'PENDING', publication: 'PENDING', sync: settings.sync ? 'PENDING' : 'OFF' };
  writeFileSync(manifest, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
  return manifest;
}

// A breakdown may be saved separately, without its summary or field name.
function containsFailureMetric(value) {
  if (typeof value === 'string' && /^[\s]*[\[{]/.test(value)) {
    try { value = JSON.parse(value); } catch { return false; }
  }
  if (!value || typeof value !== 'object') return false;
  if ('role' in value && 'at' in value && 'reason' in value && 'code' in value) return true;
  return Object.values(value).some(containsFailureMetric);
}

// Only the coordinator writes the manifest. Each result gets a fresh filename.
export function record(manifest, input, time = Date.now()) {
  const state = JSON.parse(readFileSync(manifest, 'utf8'));
  const { settings } = state;
  if (!['metrics', 'report', 'worker', 'reviewer', 'validator', 'config', 'findings', 'resolutions', 'state'].includes(input.kind)) {
    throw Error('Unknown artifact');
  }
  if (input.kind === 'metrics' && !settings.history) return null;
  const data = input.kind === 'config' ? configSnapshot(input.content) : input.content;
  if (/"(?:weekly|rate_limits|used_percent|resetsAt|resets_at|deltaPp|perHourPp)"\s*:/u.test(
    typeof data === 'string' ? data : JSON.stringify(data)))
    throw Error('Remove account usage before export');
  if (input.kind !== 'config' && !settings.history &&
      /"(?:totalTokens|cachedInputTokens|inputTokens|outputTokens|reasoningOutputTokens|wallMs|agentMs|tokensPerRequired|metrics|peak_context|queue_wait_ms|average_context|model_calls|uncached_input|critical_path|context_compactions|compactions|estimatedAfter|estimatedCacheEffectUsd|revalidation_cost)"\s*:|\d+\s*(?:токен[а-я]*|tokens?\b)/iu.test(JSON.stringify(data))) {
    throw Error('Remove metrics before saving');
  }
  if (!settings.history && (containsFailureMetric(data) || /"(?:interruptions|idleMs|resumedBy|failedTurns|byResume|autonomous)"\s*:|"type"\s*:\s*"(?:interruptions|intervention|stop|resume|finish)"/u.test(
    typeof data === 'string' ? data : JSON.stringify(data))))
    throw Error('Remove interruption metrics before saving');
  const { prefix, iso } = timestamp(time);
  const dir = dirname(manifest);
  let parent = dir;
  for (const stage of input.stages ?? []) {
    parent = join(parent, timestamp(stage.start).prefix + '_' + slug(stage.name));
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
  const { kind, thread, model, role, pr, base, head, status } = input;
  const markdown = ['report', 'worker', 'reviewer', 'validator'].includes(kind);
  const extension = markdown ? '.md' : kind === 'config' ? '.yaml' : '.json';
  const content = markdown ? data : JSON.stringify(data, null, 2);
  const file = unique(parent, prefix + '_' + slug(kind === 'report' ? role : kind), extension, content);
  const path = relative(dir, file).split(sep).join('/');
  state.files.push({ path, created: iso, kind, thread, model, role, pr, base, head, status });
  if (settings.sync && !state.localIds) state.sync = 'PENDING';
  try {
    replace(manifest, state);
  } catch (error) {
    unlinkSync(file);
    throw error;
  }
  return path;
}

export function readRun(manifest, run) {
  const state = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!run || state.run !== run || (state.project && state.project !== projectId()))
    throw Error('Wrong run or project');
  return state;
}

export function checkpoint(manifest, input, synchronize) {
  const state = JSON.parse(readFileSync(manifest, 'utf8'));
  state.verdict = input.verdict ?? state.verdict;
  state.publication = input.publication ?? state.publication;
  if (!synchronize) {
    replace(manifest, state);
    return { sync: state.sync, commit: state.commit };
  }
  state.sync = state.settings.sync && !state.localIds ? 'PENDING' : 'OFF';
  replace(manifest, state);
  if (!state.settings.sync || state.localIds) return { sync: 'OFF' };
  const result = synchronize(state.settings);
  state.sync = result.sync;
  state.ids = { ...state.ids, ...result.ids };
  state.commit = result.commit ?? state.commit;
  replace(manifest, state);
  return result;
}

export function consent({ manifest, run, decision, reference, repo }) {
  const state = readRun(manifest, run);
  if (!state.settings.sync || (repo && repo !== state.registryRepo))
    throw Error('Wrong registry scope');
  if (decision) {
    const prior = state.registry;
    if (prior?.decision === 'closed' || (state.localIds && decision !== 'closed' && decision !== 'local'))
      throw Error('Registry decision locked');
    const at = new Date().toISOString();
    if (decision === 'project') {
      if (prior || !state.project || Object.keys(state.ids ?? {}).length) throw Error('Cannot inherit permission');
      const grant = permission({});
      if (!grant.allowed) throw Error('No project permission');
      state.registry = { run, scope, decision: 'granted', reference: grant.record.reference, at,
        issuance: grant.record.issuance };
    } else {
      if (!['granted', 'denied', 'revoked', 'closed', 'blocked', 'local'].includes(decision) ||
          typeof reference !== 'string' || !reference.trim()) throw Error('Invalid registry decision');
      if (decision === 'local') {
        if (state.localIds) return consent({ manifest, run, repo });
        if (prior || Object.keys(state.ids ?? {}).length) throw Error('Cannot switch ID scope');
        state.localIds = true;
        state.sync = 'OFF';
      }
      state.registry = { run, scope, decision, reference, at };
    }
    if (prior) (state.registryHistory ??= []).push(prior);
    replace(manifest, state);
  }
  const record = state.registry;
  const matches = record?.run === run && record.scope === scope;
  let allowed = matches && record.decision === 'granted' && !state.localIds;
  if (allowed && record.issuance !== undefined) {
    const grant = permission({});
    allowed = grant.allowed && grant.project === state.project && record.issuance === grant.record.issuance;
  }
  const local = matches && record.decision === 'local' && state.localIds === true;
  return { allowed, local, record, scope };
}
