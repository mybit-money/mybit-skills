import { selection } from './schedule.mjs';
import { breakdown, planVersions } from './breakdown.mjs';
import { normalizeFinding } from './findings.mjs';

export function plan(input) {
  return selection(input).queue;
}

export function estimate(turns, rates) {
  if (!turns.length || turns.some(r => r.mixedModels || (r.compactions?.length && !r.model_calls))) return null;
  let usd = 0;
  const prices = new Map();
  for (const { provider, model, tokens } of turns) {
    const key = provider + '/' + model;
    const rate = rates[key];
    const { inputTokens, cachedInputTokens, outputTokens } = tokens ?? {};
    if (provider !== 'codex' || typeof rate?.source !== 'string' || !rate.source.trim() ||
        typeof rate.asOf !== 'string' || !Number.isFinite(Date.parse(rate.asOf)) || (rate.currency ?? 'USD') !== 'USD' ||
        ![rate.input, rate.cached, rate.output].every(value => Number.isFinite(value) && value >= 0) ||
        ![inputTokens, cachedInputTokens, outputTokens].every(value => Number.isSafeInteger(value) && value >= 0) ||
        cachedInputTokens > inputTokens) return null;
    prices.set(key, { asOf: rate.asOf, input: rate.input, cached: rate.cached, output: rate.output, source: rate.source });
    usd += ((inputTokens - cachedInputTokens) * rate.input + cachedInputTokens * rate.cached +
      outputTokens * rate.output) / 1e6;
  }
  return { currency: 'USD', usd, ratesPerMillion: Object.fromEntries(prices) };
}

export function compactionReport(turns, rates) {
  return turns.flatMap(row => (row.compactions ?? []).map(({ following, ...compact }) => {
    const price = tokens => estimate([{ provider: row.provider, model: row.model,
      mixedModels: row.mixedModels, tokens }], rates)?.usd ?? null;
    const usage = compact.tokens;
    const share = usage?.inputTokens ? usage.cachedInputTokens / usage.inputTokens : null;
    const describe = tokens => ({
      ...tokens, uncached_input: tokens.inputTokens - tokens.cachedInputTokens,
      cacheHitPct: tokens.inputTokens ? 100 * tokens.cachedInputTokens / tokens.inputTokens : null,
      estimatedUsd: price(tokens)
    });
    return { role: row.role, stage: row.stage, phase: row.phase, round: row.round, attempt: row.attempt,
      model: row.model, ...compact, tokens: usage && describe(usage),
      following: following.map(tokens => {
        const actual = describe(tokens);
        const reference = share === null ? null : Math.round(tokens.inputTokens * share);
        const hypothetical = reference === null ? null : price({ ...tokens, cachedInputTokens: reference });
        return { ...actual, cacheDeltaPp: share === null || actual.cacheHitPct === null
          ? null : actual.cacheHitPct - 100 * share,
          estimatedCacheEffectUsd: hypothetical === null ? null : actual.estimatedUsd - hypothetical };
      }) };
  }));
}

export function statistics(observations, turns, reads = [], rates = {}, changes = [], context = {}) {
  const unique = new Map();
  for (const [index, row] of turns.entries()) {
    if (row.type && row.type !== 'turn') continue;
    unique.set(row.turn ? row.thread + '/' + row.turn : index, row);
  }
  turns = [...unique.values()];
  const latest = planVersions(turns, observations, context);
  const observedCount = observations.length;
  observations = observations.filter(row => (row.planVersion ?? 0) === latest.get(row.round))
    .map(row => normalizeFinding(row));
  const bindings = new Map(observations.filter(row => row.id && row.key).map(row => [row.key, row.id]));
  const groups = Object.groupBy(observations, row => row.id ?? bindings.get(row.key) ?? row.key);
  const required = Object.values(groups).filter(group => group.some(row =>
    !row.duplicateOf && !row.duplicate && row.disposition === 'required' && row.verdict === 'confirmed'));
  const overlap = {};
  const contributions = {};
  // A continuous run can contain first reviews of several independent groups.
  const initialRounds = new Set([1]);
  for (const plan of context.plans ?? []) {
    if (plan.decisions?.some(row => row.selected && row.trigger_reason?.includes('initial')))
      initialRounds.add(plan.round);
  }
  for (const group of required) {
    for (const [phase, rows] of Object.entries(Object.groupBy(group, row =>
      initialRounds.has(row.round) ? 'initial' : row.round > 1 ? 'repeat' : 'unknown'))) {
      for (const role of new Set(rows.flatMap(row => row.roles))) {
        const key = phase + '/' + role;
        contributions[key] = (contributions[key] ?? 0) + 1;
      }
    }
    const roles = new Set(group.flatMap(row => row.roles));
    for (const a of roles) for (const b of roles) {
      const pair = a + '/' + b;
      overlap[pair] = (overlap[pair] ?? 0) + 1;
    }
  }
  const spans = turns.map(row => [row.start, row.end]).sort(([a], [b]) => a - b);
  let unionMs = 0;
  let last = 0;
  for (const [start, end] of spans) {
    unionMs += Math.max(0, end - Math.max(start, last));
    last = Math.max(last, end);
  }
  const tokens = turns.length && turns.every(row => Number.isSafeInteger(row.tokens?.totalTokens))
    ? turns.reduce((sum, row) => sum + row.tokens.totalTokens, 0) : null;
  const sizes = reads.map(row => row.bytes).sort((a, b) => a - b);
  const quantile = p => sizes[Math.ceil(p * sizes.length) - 1] ?? null;
  const accepted = required.filter(group => group.some(row => row.accepted));
  const fixed = accepted.filter(group => group.some(row => row.attempt === 1 && row.resolution === 'fixed'));
  const cost = estimate(turns, rates);
  const complexity = {};
  for (const row of changes) {
    const key = [row.repo, row.round, row.category].join('/');
    const group = complexity[key] ??= { files: 0, additions: 0, deletions: 0 };
    group.files++;
    for (const field of ['additions', 'deletions']) {
      group[field] = group[field] !== null && Number.isSafeInteger(row[field]) ? group[field] + row[field] : null;
    }
  }
  const details = breakdown(turns, observations, context, rows => estimate(rows, rates), latest);
  const compactions = turns.length && turns.every(row => Number.isSafeInteger(row.context_compactions))
    ? turns.reduce((n, row) => n + row.context_compactions, 0) : null;
  return {
    breakdown: details,
    compactions: compactionReport(turns, rates),
    observed: { observations: observedCount, turns: turns.length, reads: reads.length },
    estimated: { cost, fix: estimate(turns.filter(row => row.stage === 'fix'), rates),
      usdPerRequired: cost && required.length ? cost.usd / required.length : null },
    calculated: {
      complexity, compactions, model_calls: turns.length && turns.every(r => Number.isSafeInteger(r.model_calls))
        ? turns.reduce((n, r) => n + r.model_calls, 0) : null,
      required: required.length, overlap, contributions, unionMs, tokens,
      critical: required.filter(group => group.some(row => ['P0', 'P1'].includes(row.severity))).length,
      regressions: Object.values(groups).filter(group => group.some(row => row.history === 'regression')).length,
      partial: accepted.filter(group => group.some(row => row.resolution === 'partial-fix')).length,
      reopened: accepted.filter(group => group.some(row => row.reopened)).length,
      fixMs: turns.filter(row => row.stage === 'fix').reduce((sum, row) => sum + row.end - row.start, 0),
      tokensPerRequired: required.length && tokens !== null ? tokens / required.length : null,
      firstFixRate: accepted.length ? fixed.length / accepted.length : null,
      repeatedReads: reads.length - new Set(reads.map(row => JSON.stringify([row.file, row.version, row.range]))).size,
      bytes: { p50: quantile(.5), p95: quantile(.95), max: quantile(1) },
    },
    unavailable: { fileTokens: null, ...(compactions === null ? { compactions: null } : {}), quota: null, charges: null },
  };
}

export function experiment() {
  return { status: 'BLOCKED', pending: ['Q4', 'Q5', 'Q6'], budget: null, thresholds: null };
}

export function notice({ status, stage, role, head, reference, coverage, counts, blockers = [], questions = [] }) {
  if (!reference || !status || !role || !stage || !head) throw Error('Incomplete notice');
  const required = [status, stage, role, head, reference, ...blockers, ...questions].join('\n');
  const detail = [coverage, counts].filter(Boolean).join('\n');
  const room = 600 - required.length - 1;
  if (room <= 1 || !detail) return required;
  return required + '\n' + (detail.length > room ? detail.slice(0, room - 1) + '…' : detail);
}

export function logSummary({ exitCode, errors = [], skipped = [], totals, log, command }) {
  if (!Number.isInteger(exitCode) || !(log || command)) throw Error('Missing execution evidence');
  return { exitCode, errors, skipped, totals, log, command: log ? undefined : command };
}
