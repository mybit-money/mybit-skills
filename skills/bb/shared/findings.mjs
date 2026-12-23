// A freshly reserved ID alone is not evidence that the finding predates this round.
export function normalizeFinding(row, seen = false) {
  const id = row.id || row.previousId;
  if (row.previousId && row.previousId !== id) throw Error('Conflicting ID');
  if (row.duplicateOf || row.duplicate) return row;
  if (seen || row.previousId || row.carried || ['carryover', 'unresolved', 'partial-fix'].includes(row.history))
    return id ? { ...row, id, previousId: id } : { ...row, carried: true };
  return row;
}

// Replay every round, including closed findings, after a delayed reservation.
export function reconcile(rounds, ids = {}) {
  const identities = new Map(Object.entries(ids));
  rounds = rounds.map(round => ({ ...round, findings: round.findings.map(row => normalizeFinding(row)) }));
  for (const { findings } of rounds) {
    for (const item of findings) {
      if (!item.key || !item.id) continue;
      if (/^R\d+$/.test(item.id)) {
        if (!item.repo || !item.pr || !(item.url || item.previousUrl)) throw Error('Legacy ID requires PR and URL');
        continue;
      }
      if (identities.has(item.key) && identities.get(item.key) !== item.id) throw Error('Conflicting ID');
      identities.set(item.key, item.id);
    }
  }
  const link = key => identities.get(key) ?? key;
  const seen = new Set();
  return rounds.map(({ findings, resolutions = [], publications = [], ...metadata }) => {
    const keys = new Map(findings.map(row => [row.key, row]));
    if (keys.size !== findings.length || findings.some(row => !row.key)) throw Error('Unstable key');
    function resolve(row) {
      const original = keys.get(row.key);
      if (!original) throw Error('Missing finding');
      const target = original.duplicateOf ?? original.key;
      if (original.duplicateOf && (!keys.has(target) || keys.get(target).duplicateOf)) {
        throw Error('Invalid duplicate');
      }
      const id = identities.get(target) ?? keys.get(target).id ?? null;
      const legacy = row.id ?? original.id;
      const reference = /^R\d+$/.test(legacy) ? { legacyId: legacy, url: row.url ?? original.url ?? original.previousUrl } : {};
      return { ...row, ...reference, id, ...(row.regressionOf ? { cause: link(row.regressionOf) } : {}) };
    }
    const answered = new Set(resolutions.map(row => row.key));
    const missing = findings.filter(row => row.open && row.disposition === 'required' &&
      !row.duplicateOf && !answered.has(row.key)).map(row => row.key);
    const mapped = findings.map(row => normalizeFinding(resolve(row), seen.has(row.key)));
    for (const row of findings) if (!row.duplicateOf) seen.add(row.key);
    return { ...metadata, findings: mapped, resolutions: resolutions.map(resolve),
      publications: publications.map(resolve), missing };
  });
}

export function publicationGate({ expected, reports, base, head, current, shifts = 0, newFindings = [] }) {
  if (!base || !head || !expected.length) return 'BLOCKED';
  if (current.base !== base || current.head !== head) return shifts ? 'BLOCKED' : 'REPLAN';
  if (expected.some(role => !reports.some(row => row.role === role && row.status === 'DONE' &&
      row.base === base && row.head === head))) return 'BLOCKED';
  return newFindings.length ? 'VALIDATE' : 'READY';
}
