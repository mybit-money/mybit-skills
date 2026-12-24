import { normalizeFinding } from './findings.mjs';

const sum = values => values.length && values.every(Number.isFinite)
  ? values.reduce((n, value) => n + value, 0) : null;
const group = (rows, key, fn) => Object.fromEntries(
  Object.entries(Object.groupBy(rows, key)).map(([k, batch]) => [k, fn(batch)]));
const duration = row => row.end - row.start;

function timings(rows) {
  const values = rows.map(duration).sort((a,b) => a-b);
  const mid = Math.floor(values.length / 2);
  return { n: rows.length, min: values[0], max: values.at(-1),
    median: values.length % 2 ? values[mid] : (values[mid-1] + values[mid])/2 };
}

function usage(rows, estimate) {
  const calls = sum(rows.map(r => r.model_calls));
  const measured = rows.filter(r => r.model_calls > 0);
  const spans = rows.toSorted((a,b) => a.start-b.start);
  let unionMs = 0, end = 0;
  for (const row of spans) {
    unionMs += Math.max(0, row.end - Math.max(row.start, end));
    end = Math.max(end, row.end);
  }
  return { attempts: rows.length, unionMs, agentMs: sum(rows.map(duration)),
    elapsedMs: spans.length ? end - spans[0].start : null,
    durationMs: rows.length ? timings(rows) : null,
    contextCoverage: measured.length, model_calls: calls,
    context_compactions: sum(rows.map(r => r.context_compactions)),
    totalTokens: sum(rows.map(r => r.tokens?.totalTokens)),
    average_context: calls ? sum(rows.map(r => r.average_context * r.model_calls)) / calls : null,
    peak_context: calls ? Math.max(...rows.map(r => r.peak_context)) : null,
    uncached_input: sum(rows.map(({ tokens: t }) =>
      Number.isSafeInteger(t?.inputTokens) && Number.isSafeInteger(t?.cachedInputTokens) &&
      t.inputTokens >= t.cachedInputTokens ? t.inputTokens - t.cachedInputTokens : null)),
    cached_input: sum(rows.map(r => r.tokens?.cachedInputTokens)),
    output: sum(rows.map(r => r.tokens?.outputTokens)), cost: estimate(rows) };
}

// Dependencies include the previous occupant when a task waited for a slot.
export function criticalPath(rows) {
  const paths = new Map();
  let longest;
  for (const row of rows.toSorted((a,b) => a.start-b.start)) {
    if (!Array.isArray(row.dependencies) || !row.turn || paths.has(row.turn)) return null;
    const parents = row.dependencies.map(id => paths.get(id));
    if (parents.some(p => !p || p.end > row.start)) return null;
    const parent = parents.sort((a,b) => b.ms-a.ms)[0];
    const path = { end: row.end, ms: (parent?.ms ?? 0) + duration(row),
      turns: [...(parent?.turns ?? []), row.turn] };
    paths.set(row.turn, path);
    if (!longest || path.ms > longest.ms) longest = path;
  }
  return longest ?? null;
}

function findings(rows) {
  const originals = new Map();
  for (const row of rows) {
    if (row.duplicate || row.duplicateOf || row.verdict === 'duplicate') continue;
    originals.set(row.key ?? row.id, normalizeFinding(row));
  }
  const confirmed = [...originals.values()].filter(r => r.verdict === 'confirmed');
  return group(confirmed, r => r.primary ?? r.roles?.[0] ?? 'unknown', batch =>
    group(batch, r => r.disposition, items => ({
      count: items.length, carried: items.filter(r => r.previousId || r.carried).length,
      fresh: items.filter(r => !r.previousId && !r.carried).length
    })));
}

// Older logs implicitly belong to the initial plan. A plan with no turns still has missing checks.
export function planVersions(turns, observations, { plans = [], maps = [] }) {
  const latest = new Map();
  for (const list of [turns, plans, maps, observations]) for (const row of list) {
    const version = row.planVersion ?? 0;
    if (!Number.isSafeInteger(version) || version < 0) throw Error('Invalid plan version');
    latest.set(row.round, Math.max(latest.get(row.round) ?? 0, version));
  }
  return latest;
}

export function breakdown(turns, observations, { plans = [], maps = [] }, estimate,
  latest = planVersions(turns, observations, { plans, maps })) {
  const stats = rows => usage(rows, estimate);
  const result = {};
  for (const [round, planVersion] of latest) {
    const active = r => r.round === round && (r.planVersion ?? 0) === planVersion;
    const rows = turns.filter(r => r.round === round);
    const checks = rows.filter(r => active(r) && (r.phase === 'check' ||
      (r.stage === 'review' && !['reviewer','validator'].includes(r.role))));
    const extra = rows.filter(r => ['revalidate','reassemble'].includes(r.phase));
    const selected = plans.filter(active);
    const expected = new Set(selected.flatMap(p => p.queue));
    const started = new Set(checks.map(r => r.role));
    const versions = maps.filter(active);
    const seen = new Set(versions[0]?.findings.map(r => r.key));
    const late = new Map();
    for (const version of versions.slice(1)) for (const r of version.findings) {
      if (r.duplicateOf || r.verdict === 'duplicate') late.delete(r.key);
      else if (!seen.has(r.key))
        late.set(r.key, { key: r.key, source: r.primary, verdict: r.verdict });
    }
    const current = versions.at(-1)?.findings ?? observations.filter(active);
    result[round] = { experiments: rows[0]?.experiments, planVersion, plans: selected,
      missing: selected.length ? [...expected].filter(r => !started.has(r)) : null,
      unexpected: selected.length ? [...started].filter(r => !expected.has(r)) : null,
      checks: stats(checks), total: stats(rows),
      successful: stats(rows.filter(r => r.status === 'completed')),
      failed: stats(rows.filter(r => r.status && r.status !== 'completed')),
      byRole: group(rows, r => r.role, stats), byPhase: group(rows, r => r.phase ?? 'unknown', stats),
      waits: group(rows, r => r.wait_reason ?? 'unknown', batch => sum(batch.map(r => r.queue_wait_ms))),
      critical_path: criticalPath(rows), findings: findings(current),
      late_findings: versions.length ? [...late.values()] : null,
      revalidation_cost: rows.every(r => r.phase) ? stats(extra) : null };
  }
  return result;
}
