import { globSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const unknown = { model_calls: null, peak_context: null, average_context: null,
  context_compactions: null, observed_calls: 0 };
const integer = n => Number.isSafeInteger(n) && n >= 0;
const keys = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens', 'reasoningOutputTokens'];
const fields = fn => Object.fromEntries(keys.map(k => [k, fn(k)]));

export function rollout(session) {
  if (!/^[a-f0-9-]{36}$/i.test(session)) return [];
  try {
    const cwd = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
    const [file] = globSync('*/*/*/rollout-*-' + session + '.jsonl', { cwd });
    if (file) return readFileSync(join(cwd, file), 'utf8').split('\n');
  } catch { /* Local logs are optional. */ }
  return [];
}

function tokens(usage) {
  const values = fields(k => usage?.[k.replace(/[A-Z]/g, c => '_' + c.toLowerCase())] ?? null);
  const { inputTokens: input, cachedInputTokens: cache, outputTokens: output,
    reasoningOutputTokens: reasoning, totalTokens: total } = values;
  if (![input, cache, output, total].every(integer) || cache > input || input + output !== total ||
      !total || (reasoning !== null && (!integer(reasoning) || reasoning > output))) return null;
  return values;
}

function sum(calls) {
  return fields(k => calls.every(c => integer(c.tokens[k]))
    ? calls.reduce((n, c) => n + c.tokens[k], 0) : null);
}

function stats(sizes, count) {
  return { observed_calls: sizes.length, model_calls: sizes.length, peak_context: Math.max(...sizes),
    average_context: sizes.reduce((n, size) => n + size, 0) / sizes.length, context_compactions: count };
}

function details(compacts, calls, spans, complete) {
  return [...compacts].map(([id, event]) => {
    const index = calls.findIndex(c => c.id === id);
    const usage = calls[index]?.conflict ? null : calls[index]?.tokens ?? null;
    const before = usage?.inputTokens;
    const matches = spans.filter(s => s.start <= event.at && event.at <= s.end);
    const durationMs = matches.length === 1 ? matches[0].end - matches[0].start : null;
    const following = [];
    if (complete && usage) {
      for (const call of calls.slice(index + 1, index + 4)) {
        if (compacts.has(call.id)) break;
        following.push(call.tokens);
      }
    }
    const nextInput = following[0]?.inputTokens ?? null;
    const reduction = after => before && after !== null ? 100 * (before - after) / before : null;
    return { durationMs, tokens: usage, estimatedAfter: event.estimate,
      estimatedReductionPct: reduction(event.estimate), nextInput, nextReductionPct: reduction(nextInput),
      following };
  });
}

// BB's cumulative counters remain the baseline even when they omit compaction calls.
export function contextUsage(sample, lines, spans = []) {
  const records = new Map(), compacts = new Map(), legacy = new Map(), markers = new Set();
  const baseline = sample.total?.totalTokens - sample.tokens.totalTokens;
  let pending, invalid = false, mixedModels = false;
  for (const line of lines) {
    if (!/token_count|compacted|token_usage_record/.test(line)) continue;
    let event;
    try { event = JSON.parse(line); } catch { invalid = true; continue; }
    const at = Date.parse(event?.timestamp);
    if (!(at >= sample.start && at <= sample.end)) continue;
    const p = event.payload;
    if (event.type === 'token_usage_record') {
      const id = p?.response_id;
      const usage = tokens(p?.usage);
      if (typeof id !== 'string' || !id || !usage) { invalid = true; continue; }
      if (p.model && sample.model && p.model !== sample.model) mixedModels = true;
      if (records.has(id)) {
        const previous = records.get(id);
        if (keys.some(k => previous.tokens[k] !== usage[k])) {
          invalid = true;
          previous.conflict = true;
        }
        continue;
      }
      pending = null;
      records.set(id, { id, tokens: usage, cumulative: p.turn_token_usage?.total_tokens });
    }
    if (event.type === 'compacted') {
      const id = p?.compaction_response_id;
      if (typeof id !== 'string' || !id) markers.add(event.ordinal ?? event.timestamp);
      else if (!compacts.has(id)) {
        pending = { at, estimate: null };
        compacts.set(id, pending);
      }
    }
    if (event.type !== 'event_msg') continue;
    if (p?.type === 'context_compacted') markers.add(event.ordinal ?? event.timestamp);
    if (p?.type !== 'token_count') continue;
    const last = p.info?.last_token_usage;
    const total = p.info?.total_token_usage?.total_tokens;
    const size = last?.total_tokens;
    if (!integer(size) || !size) continue;
    if (last.input_tokens === 0 && last.output_tokens === 0) {
      if (pending) pending.estimate ??= size;
    } else if (integer(total) && total > baseline && !legacy.has(total)) legacy.set(total, size);
  }

  const calls = [...records.values()];
  if (!calls.length && !compacts.size && !invalid && !spans.length) {
    const sizes = [...legacy.values()];
    if (sizes.length && sizes.reduce((n, size) => n + size, 0) === sample.tokens.totalTokens)
      return stats(sizes, markers.size);
    return { ...unknown, observed_calls: sizes.length };
  }

  const all = sum(calls);
  const ordinary = sum(calls.filter(c => !compacts.has(c.id)));
  const matches = counters => integer(sample.tokens.totalTokens) &&
    keys.every(k => !integer(sample.tokens[k]) || counters[k] === null || counters[k] === sample.tokens[k]);
  let cumulative = 0;
  for (const call of calls) {
    cumulative += call.tokens.totalTokens;
    if (integer(call.cumulative) && call.cumulative !== cumulative) invalid = true;
  }
  // If BB starts or stops counting compactions mid-turn, require an exact boundary.
  const compactCalls = calls.filter(c => compacts.has(c.id));
  const partial = () => calls.every(c => integer(c.cumulative)) &&
    [compactCalls, compactCalls.toReversed()].some(list => {
      let included = ordinary;
      return list.some(call => {
        included = fields(k => included[k] === null || call.tokens[k] === null ? null : included[k] + call.tokens[k]);
        return matches(included);
      });
    });
  const complete = calls.length > 0 && !invalid && spans.length <= compacts.size &&
    compactCalls.length === compacts.size &&
    (matches(all) || matches(ordinary) || (compacts.size > 1 && partial()));
  const result = complete ? stats(calls.map(c => c.tokens.totalTokens), compacts.size || markers.size)
    : { ...unknown, observed_calls: calls.length };
  if (mixedModels) result.mixedModels = true;
  if (compacts.size) {
    result.compactions = details(compacts, calls, spans, complete);
    if (complete && !matches(all)) result.tokens = all;
  } else if (spans.length) {
    result.compactions = spans.map(({ start, end }) => ({ durationMs: end - start, tokens: null,
      estimatedAfter: null, estimatedReductionPct: null, nextInput: null, nextReductionPct: null, following: [] }));
  }
  return result;
}
