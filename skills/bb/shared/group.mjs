import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function complete(prs, actual) {
  return Array.isArray(prs) && prs.length > 0 && new Set(prs).size === prs.length &&
    Array.isArray(actual) && actual.length === prs.length &&
    prs.every(pr => typeof pr === 'string' && pr.trim() && actual.includes(pr));
}

// Assess the reviewed group. The coordinator still checks GitHub before each merge.
export function groupDecision({ prs, reports }) {
  if (!Array.isArray(reports) || !complete(prs, reports.map(row => row?.pr))) return 'BLOCKED';
  let owner = false, fix = false, save = false;
  for (const { verdict, base, head, current, accepted, findings } of reports) {
    if (!base || !head || base !== current?.base || head !== current?.head ||
        !Array.isArray(findings) || !['CLEAN', 'CHANGES_REQUESTED', 'NEEDS_OWNER'].includes(verdict))
      return 'BLOCKED';
    owner ||= verdict === 'NEEDS_OWNER';
    if (typeof accepted !== 'boolean') return 'BLOCKED';
    fix ||= !accepted;
    let required = false;
    for (const item of findings) {
      if (!item.id || !['P0', 'P1', 'P2', 'P3'].includes(item.severity) ||
          !['required', 'recommended', 'optional', 'ask'].includes(item.disposition)) return 'BLOCKED';
      if (item.disposition === 'ask') {
        owner = true;
        continue;
      }
      if (item.verdict !== 'confirmed') return 'BLOCKED';
      required ||= item.disposition === 'required';
      if (item.severity === 'P2') save ||= item.saved !== true;
      else if (item.severity !== 'P3' || item.disposition === 'required') fix = true;
    }
    if (verdict !== 'NEEDS_OWNER' && required !== (verdict === 'CHANGES_REQUESTED')) return 'BLOCKED';
  }
  return owner ? 'NEEDS_OWNER' : fix ? 'FIX' : save ? 'SAVE' : 'READY';
}

// Use stable task labels from the plan, not checkbox positions.
export function nextGroup({ prs, merged, selected, tasks, mode }) {
  if (!complete(prs, merged) || !Array.isArray(selected) || !selected.length || !Array.isArray(tasks) ||
      !tasks.every(t => typeof t?.id === 'string' && t.id.trim() && typeof t.done === 'boolean') ||
      new Set(tasks.map(t => t.id)).size !== tasks.length ||
      !selected.every(id => tasks.some(task => task.id === id && task.done))) return 'BLOCKED';
  if (!['auto', 'once', 'pause'].includes(mode)) return 'BLOCKED';
  if (mode === 'once' || tasks.every(task => task.done)) return 'DONE';
  return mode === 'pause' ? 'PAUSE' : 'NEXT';
}

const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function line(value) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw Error('Expected a non-empty line');
  return value.trim();
}

// Run in the checkout that owns the capability. No git operations.
export function saveDebt({ change, capability, id, source, head, title, problem, check,
  task, requirement, scenario, location, fix, severity, verdict, disposition }) {
  const parts = line(capability).split('/');
  const pr = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)(?:#[-\w]+)?$/.exec(line(source));
  if (!pr || !slug.test(line(change)) || parts.some(p => !slug.test(p)) ||
      !/^(?:R\d+|(?:LOCAL-)?[A-Z]+-\d+)$/.test(line(id)) || !/^[a-f0-9]{40}$/.test(line(head)) ||
      severity !== 'P2' || verdict !== 'confirmed' || !['required', 'recommended', 'optional'].includes(disposition))
    throw Error('Expected a confirmed P2 with a stable PR reference');
  const spec = join(...parts, 'spec.md');
  if (!existsSync(join('openspec', 'specs', spec)) &&
      !existsSync(join('openspec', 'changes', change, 'specs', spec))) throw Error('Unknown capability');

  const key = pr[1].toLowerCase() + '#' + pr[2] + '/' + id;
  const marker = '<!-- debt ' + key + ' -->';
  const lines = [marker, '## ' + id + ' · P2 · ' + line(title), '',
    '- Источник — [' + key + '](' + source + '), проверен `' + head + '`',
    '- Изменение — `' + change + '`' + (task ? ', задача ' + line(task) : ''),
    '- Статус — open, ' + disposition + ', ' + new Date().toISOString().slice(0, 10)];
  for (const [label, value] of [['Требование', requirement], ['Сценарий', scenario], ['Код', location],
    ['Проблема', line(problem)], ['Проверка', line(check)], ['Предложение', fix]])
    if (value) lines.push('- ' + label + ' — ' + line(value));

  let dir = 'openspec';
  if (!lstatSync(dir).isDirectory()) throw Error('Expected an OpenSpec directory');
  for (const part of ['debt', ...parts.slice(0, -1)]) {
    dir = join(dir, part);
    if (!existsSync(dir)) mkdirSync(dir);
    if (!lstatSync(dir).isDirectory()) throw Error('Expected a debt directory');
  }
  const path = join(dir, parts.at(-1) + '.md');
  let previous = '';
  if (existsSync(path)) {
    if (!lstatSync(path).isFile()) throw Error('Expected a debt file');
    previous = readFileSync(path, 'utf8');
    if (previous.split(/\r?\n/).includes(marker)) return { path, key, added: false };
  }
  const prefix = previous ? (previous.endsWith('\n') ? '\n' : '\n\n') : '# Наследство · ' + capability + '\n\n';
  appendFileSync(path, prefix + lines.join('\n') + '\n');
  return { path, key, added: true };
}
