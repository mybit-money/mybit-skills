import { globSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const unknown = { model_calls: null, peak_context: null, average_context: null,
  context_compactions: null, observed_calls: 0 };

// A final BB usage snapshot alone cannot establish the peak or number of calls.
export function contextUsage(sample, lines) {
  const calls = new Map(), compacted = new Set();
  const baseline = sample.total?.totalTokens - sample.tokens.totalTokens;
  for (const line of lines) {
    if (!line.includes('token_count') && !line.includes('compacted')) continue;
    const event = JSON.parse(line);
    const at = Date.parse(event.timestamp);
    if (!(at >= sample.start && at <= sample.end)) continue;
    if (event.type === 'compacted') compacted.add(event.ordinal ?? event.timestamp);
    if (event.type !== 'event_msg') continue;
    const { type, info } = event.payload;
    if (type === 'context_compacted') compacted.add(event.ordinal ?? event.timestamp);
    if (type !== 'token_count') continue;
    const total = info?.total_token_usage?.total_tokens;
    const size = info?.last_token_usage?.total_tokens;
    if (total <= baseline || calls.has(total)) continue;
    if (Number.isSafeInteger(total) && Number.isSafeInteger(size) && size > 0) calls.set(total, size);
  }
  const sizes = [...calls.values()];
  const sum = sizes.reduce((n, size) => n + size, 0);
  if (!sum || sum !== sample.tokens.totalTokens) return { ...unknown, observed_calls: sizes.length };
  return { observed_calls: sizes.length, model_calls: sizes.length, peak_context: Math.max(...sizes),
    average_context: sum / sizes.length, context_compactions: compacted.size };
}

export function telemetry(sample) {
  if (!/^[a-f0-9-]{36}$/i.test(sample.session)) return unknown;
  try {
    const cwd = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
    const [file] = globSync('*/*/*/rollout-*-' + sample.session + '.jsonl', { cwd });
    if (file) return contextUsage(sample, readFileSync(join(cwd, file), 'utf8').trim().split('\n'));
  } catch { /* Missing, incomplete or concurrently appended logs are not fatal. */ }
  return unknown;
}
