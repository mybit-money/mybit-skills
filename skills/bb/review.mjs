export function plan({ applicable, previous, changed = [], findings = [], contract, authorization, ui }) {
  if (!previous || previous.baseChanged || !previous.ancestor || !previous.reliable) return [...new Set(applicable)];
  const directions = new Set(changed);
  for (const finding of findings) {
    if (finding.open && finding.disposition === 'required' && !finding.duplicate) {
      for (const role of finding.directions) directions.add(role);
    }
  }
  if (contract) directions.add('spec');
  if (authorization) directions.add('security');
  if (ui) directions.add('ui');
  return [...directions];
}

export function statistics(observations, turns, reads = []) {
  const groups = Object.groupBy(observations, row => row.id ?? row.key);
  const required = Object.values(groups).filter(group => group.some(row =>
    row.disposition === 'required' && row.verdict === 'confirmed'));
  const overlap = {};
  for (const group of required) {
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
  const tokens = turns.length && turns.every(row => Number.isSafeInteger(row.tokens.totalTokens))
    ? turns.reduce((sum, row) => sum + row.tokens.totalTokens, 0) : null;
  const sizes = reads.map(row => row.bytes).sort((a, b) => a - b);
  const quantile = p => sizes[Math.ceil(p * sizes.length) - 1] ?? null;
  const accepted = required.filter(group => group.some(row => row.accepted));
  const fixed = accepted.filter(group => group.some(row => row.attempt === 1 && row.resolution === 'fixed'));
  return {
    observed: { observations: observations.length, turns: turns.length, reads: reads.length },
    calculated: {
      required: required.length, overlap, unionMs, tokens,
      tokensPerRequired: required.length && tokens !== null ? tokens / required.length : null,
      firstFixRate: accepted.length ? fixed.length / accepted.length : null,
      repeatedReads: reads.length - new Set(reads.map(row => JSON.stringify([row.file, row.version, row.range]))).size,
      bytes: { p50: quantile(.5), p95: quantile(.95), max: quantile(1) },
    },
    unavailable: { fileTokens: null, compactions: null, quota: null, charges: null },
  };
}

export function experiment() {
  return { status: 'BLOCKED', pending: ['Q4', 'Q5', 'Q6'], budget: null, thresholds: null };
}
