import { mkdirSync, writeFileSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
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

export function startRun(root, { config, thread, change, time = Date.now() }) {
  const settings = policy(config);
  if (!settings.local) return null;
  if (!/^thr_[a-zA-Z0-9_-]+$/.test(thread)) throw Error('Invalid thread');
  const { prefix, iso } = timestamp(time);
  const stem = [prefix, slug(change), slug(thread.slice(4))].join('_');
  const runs = join(root, 'runs');
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  const dir = unique(runs, stem, '');
  const manifest = join(dir, prefix + '_manifest.json');
  const state = { version: 2, thread, change, created: iso, settings, files: [],
    verdict: 'PENDING', publication: 'PENDING', sync: settings.sync ? 'PENDING' : 'OFF' };
  writeFileSync(manifest, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
  return manifest;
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
  if (input.kind !== 'config' && !settings.history &&
      /"(?:totalTokens|cachedInputTokens|inputTokens|outputTokens|reasoningOutputTokens|wallMs|agentMs|tokensPerRequired|metrics)"\s*:|\d+\s*(?:токен[а-я]*|tokens?\b)/iu.test(JSON.stringify(data))) {
    throw Error('Remove metrics before saving');
  }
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
  if (settings.sync) state.sync = 'PENDING';
  try {
    replace(manifest, state);
  } catch (error) {
    unlinkSync(file);
    throw error;
  }
  return path;
}

function replace(manifest, state) {
  const temp = manifest + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 });
  renameSync(temp, manifest);
}

export function checkpoint(manifest, input, synchronize) {
  const state = JSON.parse(readFileSync(manifest, 'utf8'));
  state.verdict = input.verdict ?? state.verdict;
  state.publication = input.publication ?? state.publication;
  state.sync = state.settings.sync ? 'PENDING' : 'OFF';
  replace(manifest, state);
  if (!state.settings.sync) return { sync: 'OFF' };
  const result = synchronize(state.settings);
  state.sync = result.sync;
  state.ids = { ...state.ids, ...result.ids };
  state.commit = result.commit ?? state.commit;
  replace(manifest, state);
  return result;
}
