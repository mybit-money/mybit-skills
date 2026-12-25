// Failure and episode rows can appear without their field name in Markdown.
function containsDetail(text) {
  if (/"type"\s*:\s*"(?:skills|turn|missing|evidence|interruptions|intervention|stop|resume|finish)"/u.test(text)) return true;
  if (/"(?:episodes|compactions|checks)"\s*:\s*\[\s*\{/u.test(text)) return true;
  for (const [object] of text.matchAll(/\{[^{}]*\}/gu)) {
    const keys = new Set([...object.matchAll(/"(\w+)"\s*:/gu)].map(match => match[1]));
    if (['role', 'at', 'reason', 'code'].every(key => keys.has(key))) return true;
    if (keys.has('start') && keys.has('end') && (keys.has('idleMs') || keys.has('turn'))) return true;
  }
  return false;
}

// Use the same policy for local artifacts and the reviewed copy sent to the archive.
export function checkMetrics(settings, kind, data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  const summary = settings.measure && typeof data === 'string' &&
    ['report', 'worker', 'reviewer', 'validator'].includes(kind);
  if (/"(?:weekly|rate_limits|used_percent|resetsAt|resets_at|deltaPp|perHourPp)"\s*:/u.test(text))
    throw Error('Remove account usage before export');
  if (/"type"\s*:\s*"(?:provider\/error|turn\/[^"]+|client\/turn\/requested|thread\/tokenUsage\/updated)"|"(?:errorInfo|errorText|rawLog)"\s*:/u.test(text))
    throw Error('Remove raw events and provider errors before export');
  if (settings.history) return;
  if (containsDetail(text)) throw Error('Remove interruption metrics before saving');
  if (summary) return;
  if (kind !== 'config' &&
      /"(?:totalTokens|cachedInputTokens|inputTokens|outputTokens|reasoningOutputTokens|wallMs|agentMs|tokensPerRequired|metrics|peak_context|queue_wait_ms|average_context|model_calls|uncached_input|critical_path|context_compactions|compactions|estimatedAfter|estimatedCacheEffectUsd|revalidation_cost)"\s*:|\d+\s*(?:токен[а-я]*|tokens?\b)/iu.test(text)) {
    throw Error('Remove metrics before saving');
  }
  if (/"(?:interruptions|idleMs|resumedBy|failedTurns|byResume|autonomous)"\s*:/u.test(text))
    throw Error('Remove interruption metrics before saving');
}
