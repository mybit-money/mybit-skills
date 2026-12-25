// Weekly usage belongs to the account. Never attach it to a turn or export it.
const margin = 5 * 60_000;
const week = 10080 * 60_000;

function point(at, used, reset) {
  if (Number.isFinite(used) && used >= 0 && used <= 100 && Number.isSafeInteger(reset) &&
      reset * 1000 > at && reset * 1000 <= at + week + 1000) return { at, used, reset };
}

export function snapshots(lines, start, end) {
  const result = [];
  for (const line of lines) {
    if (!line.includes('rate_limits')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const at = Date.parse(event?.timestamp);
    if (!(at >= start - margin && at <= end) || event.type !== 'event_msg' ||
        event.payload?.type !== 'token_count') continue;
    const limits = event.payload.rate_limits;
    if (limits?.limit_id && limits.limit_id !== 'codex') continue;
    for (const window of [limits?.primary, limits?.secondary]) {
      if (window?.window_minutes !== 10080) continue;
      const sample = point(at, window.used_percent, window.resets_at);
      if (sample) result.push(sample);
    }
  }
  return result;
}

export function currentPoint(usage, at) {
  if (usage?.codex?.status !== 'ok') return;
  const windows = usage.codex.windows?.filter(w => w.kind === 'weekly') ?? [];
  if (windows.length === 1)
    return point(at, windows[0].usedPercent, Math.round(Date.parse(windows[0].resetsAt) / 1000));
}

function interval(points, start, end) {
  const before = points.findLast(p => p.at < start && start - p.at <= margin && p.reset * 1000 > start);
  const samples = points.filter(p => p.at >= start && p.at <= end);
  if (before && samples[0]?.at !== start) samples.unshift(before);
  const segments = [];
  for (const { at, used, reset } of samples) {
    let segment = segments.at(-1);
    // Compare against a fixed reset, not a drifting chain of adjacent timestamps.
    if (!segment || Math.abs(segment.resetsAt - reset) > 1 || used < segment.after ||
        at >= segment.resetsAt * 1000 + 1000) {
      segment = { from: at, before: used, resetsAt: reset };
      segments.push(segment);
    }
    segment.to = at;
    segment.after = used;
    segment.deltaPp = at > segment.from ? used - segment.before : null;
  }
  const first = segments[0], last = segments.at(-1);
  const initial = first && first.from <= start + margin && (first.from <= start || first.from < last.to)
    ? first.before : null;
  const final = last && last.to >= Math.max(start, end - margin) && end < last.resetsAt * 1000
    ? last.after : null;
  const deltaPp = initial !== null && final !== null && segments.length === 1 && end > start
    ? first.deltaPp : null;
  return { start, end, before: initial, after: final, deltaPp,
    perHourPp: deltaPp === null ? null : deltaPp * 3600000 / (end - start),
    remaining: final === null ? null : 100 - final, resetsAt: final === null ? null : last.resetsAt,
    segments };
}

export function weeklyReport(points, turns, start, end, current) {
  if (current && !points.some(p => p.at >= Math.max(start, end - margin) && p.reset * 1000 > end)) {
    try {
      const sample = currentPoint(current(), end);
      if (sample) points.push(sample);
    } catch { /* Missing account readings are optional. */ }
  }
  points.sort((a, b) => a.at - b.at);
  const span = rows => ({ round: rows[0].round,
    ...interval(points, Math.min(...rows.map(r => r.start)), Math.max(...rows.map(r => r.end))) });
  const groups = key => Object.values(Object.groupBy(turns, key));
  return { scope: 'account', rounded: true, run: interval(points, start, end),
    stages: groups(r => r.stage + '/' + r.round).map(rows => ({ stage: rows[0].stage, ...span(rows) })),
    rounds: groups(r => r.round).map(span) };
}
