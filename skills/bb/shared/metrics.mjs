import { contextUsage, rollout } from './context.mjs';
import { snapshots as weeklySnapshots, weeklyReport } from './weekly.mjs';
import { normalizeFinding } from './findings.mjs';
import { breakdown } from './breakdown.mjs';
import { compactionReport, estimate } from './review.mjs';
import { modes } from './schedule.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { interruptions, lifecycle, taskScope, transition } from './interruptions.mjs';

const counters = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens'];
const dimensions = ['correctness', 'spec', 'standards', 'lean', 'security', 'performance', 'ui', 'tests'];
const roles = [...dimensions, 'worker', 'reviewer', 'validator'];
const entrySkills = ['bb-review', 'bb-orchestrate'];
const verdicts = ['confirmed', 'false-positive', 'duplicate', 'needs-evidence', 'owner-decision'];
const integer = n => Number.isSafeInteger(n) && n >= 0;
const planKey = row => row.round + '/' + (row.planVersion ?? 0);
const fields = (keys, fn) => Object.fromEntries(keys.map(key => [key, fn(key)]));

function snapshot(usage) {
  return fields(counters, key => {
    const n = usage?.[key] ?? (key === 'cachedInputTokens' ? usage?.cacheReadInputTokens : null);
    return integer(n) ? n : null;
  });
}

const pageSize = 200;
function bb(args) {
  // On Windows bb.cmd forwards to the Node entry point. Avoid shell argument expansion.
  const windows = process.platform === 'win32';
  return JSON.parse(execFileSync(windows ? process.execPath : 'bb',
    windows ? [process.env.BB_CLI, ...args] : args,
    { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 30000,
      stdio: ['ignore', 'pipe', 'ignore'] }));
}

function readPage(thread, after) {
  return bb(['thread', 'log', thread, '--json', '--limit', String(pageSize), '--after-seq', String(after)]);
}

// Keep only lifecycle markers, counters and execution settings. Never persist raw logs.
export function readEvents(thread, pageFor = readPage) {
  const events = [];
  const observe = lifecycle();
  let after = 0;
  while (true) {
    const page = pageFor(thread, after);
    for (const event of page) {
      let row;
      if (event.threadId !== thread || event.seq <= after) throw Error('Invalid bb log sequence');
      after = event.seq;
      if (['item/started', 'item/completed'].includes(event.type) &&
          event.data?.item?.type === 'contextCompaction' && event.data.item.id) {
        events.push({ type: event.type, turn: event.scope?.turnId, at: event.createdAt, item: event.data.item.id });
      }
      if (['client/turn/requested', 'turn/started', 'turn/completed', 'thread/tokenUsage/updated'].includes(event.type)) {
        const { providerThreadId, status, execution, tokenUsage } = event.data ?? {};
        row = { type: event.type, turn: event.scope?.turnId, at: event.createdAt,
          session: providerThreadId, status, model: execution?.model, reasoning: execution?.reasoningLevel,
          total: tokenUsage && snapshot(tokenUsage.total) };
        events.push(row);
      }
      observe(event, row);
    }
    if (page.length < pageSize) return events;
  }
}

function spans(events, turn) {
  const starts = new Map(), completed = new Map();
  for (const e of events) {
    if (e.turn !== turn || !e.item || !integer(e.at)) continue;
    if (e.type === 'item/started' && !starts.has(e.item)) starts.set(e.item, e.at);
    const start = starts.get(e.item);
    if (e.type === 'item/completed' && start <= e.at && !completed.has(e.item))
      completed.set(e.item, { start, end: e.at });
  }
  return [...completed.values()];
}

function enrich(sample, lines, events) {
  const context = contextUsage(sample, lines, spans(events, sample.turn));
  const { inputTokens: count, cachedInputTokens: cache } = context.tokens ?? sample.tokens;
  return { ...sample, ...context,
    uncached_input: integer(count) && integer(cache) && count >= cache ? count - cache : null };
}

// "last" is a single model call. Subtract the previous turn's final cumulative snapshot.
export function measure(events, previous = []) {
  const starts = events.filter(e => e.type === 'turn/started');
  return measureTurn(events, previous, starts.at(-1), starts.at(-2));
}

function measureTurn(events, previous, start, before) {
  if (!start?.turn) return null;
  const end = events.findLast(e => e.type === 'turn/completed' && e.turn === start.turn);
  if (!end || !integer(start.at) || !integer(end.at) || end.at < start.at) return null;
  const request = events.slice(0, events.indexOf(start)).findLast(e => e.type === 'client/turn/requested');
  const usage = turn => events.findLast(e => e.type === 'thread/tokenUsage/updated' && e.turn === turn);
  const last = usage(start.turn);
  const base = before && (usage(before.turn) ?? previous.find(r => r.turn === before.turn));
  const session = last?.session ?? start.session;
  const total = snapshot(last?.total);
  const reset = before && (!base || base.session !== session ||
    counters.some(k => integer(base.total?.[k]) && integer(total[k]) && total[k] < base.total[k]));
  const tokens = fields(counters, k => {
    const baseline = before ? base?.total?.[k] : 0;
    return !reset && integer(baseline) && integer(total[k]) ? total[k] - baseline : null;
  });
  return { turn: start.turn, session, status: end.status, start: start.at, end: end.at,
    retry: start.retry, resumedBy: start.resumedBy, failure: end.failure,
    model: request?.model, reasoning: request?.reasoning, tokens, total };
}

function stats(rows) {
  const sum = key => rows.every(r => integer(r.tokens[key]))
    ? rows.reduce((acc, r) => acc + r.tokens[key], 0) : null;
  const tokens = fields(counters, sum);
  const wallMs = Math.max(...rows.map(r => r.end)) - Math.min(...rows.map(r => r.start));
  const agentMs = rows.reduce((acc, r) => acc + r.end - r.start, 0);
  const cacheHitPct = tokens.inputTokens && tokens.cachedInputTokens !== null
    ? Math.round(1000 * tokens.cachedInputTokens / tokens.inputTokens) / 10 : null;
  const count = key => rows.every(r => integer(r[key])) ? rows.reduce((n, r) => n + r[key], 0) : null;
  return { wallMs, agentMs, ...tokens, cacheHitPct, model_calls: count('model_calls'),
    unverifiedCompactionTurns: rows.filter(r => r.compactions?.length && !r.model_calls).length,
    context_compactions: count('context_compactions'), missingUsage: rows.filter(r => r.tokens.totalTokens === null).length };
}

export function summarize(records) {
  const turns = new Map(), findings = new Map();
  for (const row of records) {
    if (row.type === 'findings') findings.set(planKey(row), row.counts);
    else if (!row.type || row.type === 'turn') turns.set(row.thread + '/' + row.turn, row);
  }
  const rows = [...turns.values()];
  if (!rows.length) return { total: null, stages: [], checks: [] };
  const stages = [], checks = [];
  for (const group of Object.values(Object.groupBy(rows, r => r.stage + '/' + r.round))) {
    const { stage, round } = group[0];
    stages.push({ stage, round, ...stats(group) });
    const byRole = Object.groupBy(group, r => r.role + '/' + (r.planVersion ?? 0));
    for (const tasks of Object.values(byRole)) {
      const { role, planVersion = 0 } = tasks[0];
      const models = [...new Set(tasks.map(r => [r.provider, r.model, r.reasoning].join('/')))];
      const results = stage === 'review' && findings.get(planKey(tasks[0]))?.[role];
      checks.push({ stage, round, planVersion, role, models, ...stats(tasks), findings: results || null });
    }
  }
  return { total: stats(rows), stages, checks };
}

function countsByRole(findings) {
  return fields(Object.keys(findings), role => {
    const list = findings[role];
    if (!dimensions.includes(role) || !Array.isArray(list) || list.some(v => !verdicts.includes(v))) {
      throw Error('Invalid validator results');
    }
    return { found: list.length, ...fields(verdicts, v => list.filter(x => x === v).length) };
  });
}

function label(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._:/-]{1,128}$/.test(value)) throw Error('Invalid label');
  return value;
}

export function configSnapshot(config) {
  if (!config) return null;
  const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9._:/-]{1,128}$/.test(value) ? value : null;
  const execution = role => fields(['provider', 'model', 'reasoning'], key => identifier(role?.[key]));
  const limit = key => integer(config[key]) && config[key] > 0 ? config[key] : null;
  return {
    ...fields(['defaults', 'worker', 'reviewer', 'validator'], key => execution(config[key])),
    dimensions: fields(dimensions, key => execution(config.dimensions?.[key])),
    experiments: modes(config),
    max_parallel: limit('max_parallel'),
    max_fix_rounds: limit('max_fix_rounds'),
    metrics: fields(['enabled', 'show_summary', 'show_breakdown', 'save_history', 'publish_to_pr'], key =>
      typeof config.metrics?.[key] === 'boolean' ? config.metrics[key] : null),
  };
}

function skillsVersion({ entrypoint, entrySkill, prompt, effectiveConfig }) {
  const git = (...args) => execFileSync('git', args, {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const sha256 = content => createHash('sha256').update(content).digest('hex');
  const hash = path => {
    try { return sha256(readFileSync(path)); }
    catch { return null; }
  };
  const local = fields(entrySkills, name => hash(join(import.meta.dirname, '..', name, 'SKILL.md')));
  const entrySha256 = entrypoint ? hash(entrypoint) : null;
  const skill = entrySkills.includes(entrySkill) ? entrySkill : null;
  const version = {
    branch: null, commit: null, dirty: null, local, entrySha256,
    entrySkill: skill,
    entryMatchesLocal: entrySha256 && local[skill] ? entrySha256 === local[skill] : null,
    prompts: {
      requestSha256: typeof prompt === 'string' ? sha256(prompt) : null,
      localExamplesSha256: hash(join(import.meta.dirname, '..', '..', '..', 'prompts', 'bb-openspec.md')),
    },
    effectiveConfig: configSnapshot(effectiveConfig),
  };
  try {
    version.commit = git('rev-parse', 'HEAD');
    version.branch = git('branch', '--show-current') || null;
    version.dirty = !!git('status', '--porcelain', '--untracked-files=normal');
  } catch { /* Missing Git metadata must not block token collection. */ }
  return version;
}

// Persist only the structured identifiers needed to replay a report.
function evidence(input) {
  const plans = (input.plans ?? []).map(({ object, round, planVersion = 0, queue, decisions }) => ({
    object: label(object?.replace('#', '/')), round, planVersion, queue: queue.map(label),
    decisions: decisions.map(({ role, selected, trigger_reason }) => ({
      role: label(role), selected: selected === true, trigger_reason: trigger_reason.map(label)
    }))
  }));
  const maps = (input.maps ?? []).map(({ round, planVersion = 0, findings }) => ({
    round, planVersion, findings: findings.map(item => {
      const row = normalizeFinding(item);
      return { carried: row.carried === true, ...fields(
        ['key', 'primary', 'verdict', 'disposition', 'previousId', 'duplicateOf', 'id'],
        key => row[key] ? label(row[key]) : null) };
    })
  }));
  if ([...plans, ...maps].some(row => !integer(row.round) || !integer(row.planVersion)))
    throw Error('Invalid evidence round or plan version');
  return { plans, maps };
}

// Read each local session once per report. Replay replaces only in-memory rows.
function localReport(input, records, { env, read, load, current }) {
  const { run, replay } = input;
  const turns = [...new Map(records.filter(r => !r.type || r.type === 'turn')
    .map(r => [r.thread + '/' + r.turn, r])).values()];
  const latest = Math.max(run, ...turns.map(r => r.end));
  const historical = replay || input.end !== undefined;
  const end = input.end ?? (replay ? latest : Date.now());
  if (!integer(end) || end < latest) throw Error('Invalid report end');
  if (!replay && input.show_summary === false) return { turns };

  const points = [];
  const sessions = Object.groupBy([...turns.keys()].filter(i => turns[i].provider === 'codex' && turns[i].session),
    i => turns[i].session);
  const coordinator = input.coordinatorSession ?? (historical ? null : env.CODEX_THREAD_ID);
  if (coordinator && input.show_summary !== false) sessions[coordinator] ??= [];
  for (const [session, indices] of Object.entries(sessions)) {
    const lines = read(session);
    if (input.show_summary !== false) points.push(...weeklySnapshots(lines, run, end));
    if (!replay) continue;
    for (const index of indices) {
      const row = turns[index];
      if (row.compactions?.length && row.model_calls) continue;
      let updated = enrich(row, lines, []);
      if (updated.compactions?.length && /^thr_[a-zA-Z0-9_-]+$/.test(row.thread)) {
        try { updated = enrich(row, lines, load(row.thread)); } catch { /* BB history is optional. */ }
      }
      if (updated.model_calls !== null) turns[index] = updated;
    }
  }
  const fallback = !historical && input.liveUsage === true ? current : null;
  return { turns, end, weekly: input.show_summary === false ? null : weeklyReport(points, turns, run, end, fallback) };
}

export function collect(input, { load = readEvents, home = homedir(), env = process.env,
  read = rollout, current = () => bb(['settings', 'usage', '--json']) } = {}) {
  if (input.enabled === false || input.effectiveConfig?.metrics?.enabled === false) return { disabled: true };
  const { run, tasks = [], findings, round } = input;
  const save_history = input.effectiveConfig?.metrics?.save_history === false ? false : input.save_history ?? false;
  if (input.replay && (save_history || tasks.length || input.start || findings || input.plans || input.maps))
    throw Error('Replay requires read-only records');
  const parent = env.BB_THREAD_ID;
  const settings = input.effectiveConfig?.metrics;
  if (settings?.enabled === false) return { disabled: true };
  const keep = save_history && settings?.save_history !== false;
  if (input.replay && (keep || tasks.length || input.start || findings || input.plans || input.maps))
    throw Error('Replay requires read-only records');
  if (!/^thr_[a-zA-Z0-9_-]+$/.test(parent) || !integer(run) || typeof save_history !== 'boolean') {
    throw Error('Invalid coordinator, run or history setting');
  }
  const file = join(home, '.bb', 'thread-storage', parent, 'review-metrics', run + '.jsonl');
  const experiments = modes(input.effectiveConfig, input.overrides);
  const records = keep
    ? (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(s => JSON.parse(s)) : [])
    : [...(input.records ?? [])];
  if (records.some(r => r.run !== undefined && r.run !== run)) throw Error('Wrong metrics run');
  const added = [], unavailable = [];
  const append = data => {
    const row = { version: 1, project: env.BB_PROJECT_ID, parent, run, ...data };
    if (keep) {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
    }
    records.push(row);
    added.push(row);
  };
  if (input.start && !records.length) append({ type: 'skills', experiments, skills: skillsVersion(input) });
  transition(input, records, append, ['coordinator', ...roles], Date.now());
  const saved = records.find(r => r.type === 'skills')?.experiments ?? experiments;
  const snapshots = records.filter(r => r.type === 'evidence').map(r => r.value);
  if (input.plans?.length || input.maps?.length) {
    const value = evidence(input);
    if (!snapshots.some(row => JSON.stringify(row) === JSON.stringify(value))) {
      append({ type: 'evidence', value });
      snapshots.push(value);
    }
  }
  for (const task of tasks) {
    const { thread, stage, round, role, planVersion = 0 } = task;
    if (!/^thr_[a-zA-Z0-9_-]+$/.test(thread) || !integer(round) || !integer(planVersion) ||
        !['implementation', 'review', 'fix'].includes(stage) ||
        !roles.includes(role)) throw Error('Invalid task');
    const phase = task.phase ?? (dimensions.includes(role) ? 'check' : stage === 'review' ? role : stage);
    // Reserve a position on first sight, even when BB has not delivered the completion yet.
    const attempts = new Map(), lastTurn = new Map();
    const reserve = (owner, id) => {
      const key = owner + '/' + id;
      if (!attempts.has(key)) {
        attempts.set(key, { attempt: attempts.size + 1, prior: lastTurn.get(owner) });
        lastTurn.set(owner, id);
      }
      return attempts.get(key);
    };
    for (const row of records) {
      if (row.role !== role || row.stage !== stage || row.phase !== phase || planKey(row) !== planKey(task)) continue;
      const id = row.turn ?? row.expectedTurn;
      if (id) reserve(row.thread, id);
    }
    const missing = (reason, expectedTurn) => {
      unavailable.push({ thread, role, reason });
      const latest = records.findLast(r => r.thread === thread && r.role === role &&
        r.round === round && r.stage === stage && r.planVersion === planVersion &&
        (expectedTurn ? r.expectedTurn === expectedTurn : !r.expectedTurn));
      if (latest?.type !== 'missing') append({ type: 'missing', thread, role, stage, round, planVersion,
        expectedTurn, phase: label(phase), attempt: expectedTurn ? reserve(thread, expectedTurn).attempt : undefined });
    };
    let pending;
    try {
      const previous = records.filter(r => r.thread === thread);
      const seen = new Set(previous.map(r => r.turn).filter(Boolean));
      const events = load(thread);
      const starts = events.filter(e => e.type === 'turn/started');
      if (!starts.length) missing('no completed turn');
      // BB may finish a retry before the coordinator reads the failed attempt.
      for (const [index, start] of starts.entries()) {
        if (seen.has(start.turn)) continue;
        pending = start.turn;
        const sample = measureTurn(events, previous, start, starts[index - 1]);
        if (!sample) {
          missing('no completed turn', start.turn);
          continue;
        }
        if (sample.end < run) continue;
        seen.add(sample.turn);
        const ready = !sample.retry && integer(task.ready) && task.ready <= sample.start ? task.ready : null;
        const { attempt, prior } = reserve(thread, sample.turn);
        let dependencies = Array.isArray(task.dependencies) ? task.dependencies.map(label) : null;
        if (sample.retry && dependencies) {
          if (!prior) dependencies = null;
          else if (!dependencies.includes(prior)) dependencies.push(prior);
        }
        const lines = task.provider === 'codex' ? read(sample.session) : [];
        sample.model = label(sample.model ?? task.model);
        append({ type: 'turn', experiments: saved, planVersion, phase: label(phase), attempt,
          ...taskScope(task), ready, queue_wait_ms: ready === null ? null : sample.start - ready,
          wait_reason: task.wait_reason ? label(task.wait_reason) : null,
          dependencies,
          stage, round, role, thread, ...enrich(sample, lines, events), provider: label(task.provider),
          reasoning: label(sample.reasoning ?? task.reasoning) });
      }
    } catch (error) {
      // Errors from bb may contain raw log content. Expose only the code.
      missing(error.code ?? 'measurement unavailable', pending);
    }
  }
  if (findings) {
    const { planVersion = 0 } = input;
    if (!integer(round) || !integer(planVersion)) throw Error('Invalid validator round or plan version');
    const counts = countsByRole(findings);
    const prev = records.findLast(r => r.type === 'findings' && planKey(r) === planKey(input));
    if (JSON.stringify(prev?.counts) !== JSON.stringify(counts)) append({ type: 'findings', round, planVersion, counts });
  }
  const result = { added, unavailable, history: keep && records.length ? file : null };
  if (input.report) {
    result.skills = records.find(r => r.type === 'skills')?.skills ?? null;
    const { turns, end, weekly } = localReport(input, records, { env, read, load, current });
    const { total, stages, checks } = summarize([...records.filter(r => r.type === 'findings'), ...turns]);
    if (input.show_summary !== false) Object.assign(result, { total, stages, weekly, elapsedMs: end - run });
    if (input.show_breakdown !== false) {
      result.checks = checks;
      result.compactions = compactionReport(turns, input.rates ?? {});
      const plans = new Map();
      for (const plan of snapshots.flatMap(row => row.plans)) plans.set(planKey(plan) + '/' + plan.object, plan);
      const details = { plans: [...plans.values()], maps: snapshots.flatMap(row => row.maps) };
      result.breakdown = breakdown(turns, [], details, rows => estimate(rows, input.rates ?? {}));
    }
    if (input.show_summary !== false || input.show_breakdown !== false || input.stop || input.finished) {
      const finish = records.find(r => r.type === 'finish');
      const latest = records.reduce((n, r) => Math.max(n, r.end ?? r.at ?? run), run);
      const until = finish?.at ?? input.end ?? (input.replay ? latest : Date.now());
      const origin = records.find(r => r.parent)?.parent ?? parent;
      const prior = records.findLast(r => r.type === 'interruptions');
      const frozen = finish && prior?.summary.status === 'finished' && prior.summary.complete;
      const report = frozen ? prior : interruptions(records, run, until, () => {
        if (!/^thr_[a-zA-Z0-9_-]+$/.test(origin)) throw Error('Invalid coordinator');
        return load(origin);
      }, input.incomplete === true || unavailable.length > 0);
      if (input.show_summary !== false) {
        result.interruptions = report.summary;
        if (finish || input.end !== undefined || input.replay) result.elapsedMs = until - run;
      }
      if (input.show_breakdown !== false) Object.assign(result, { episodes: report.episodes, failures: report.failures });
      if (!input.replay && (input.stop || input.finished) && !frozen &&
          JSON.stringify(prior?.summary) !== JSON.stringify(report.summary))
        append({ type: 'interruptions', at: until, ...report });
    }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
    console.log(JSON.stringify(collect(input)));
  } catch (error) {
    console.error('Metrics unavailable:', error.code ?? (error instanceof SyntaxError ? 'invalid JSON' : error.message));
    process.exitCode = 1;
  }
}
