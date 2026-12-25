import { groupDecision, nextGroup, saveDebt } from './group.mjs';
import { modes, advance, selection } from './schedule.mjs';
import { readFileSync } from 'node:fs';
import { startRun, record, policy, checkpoint, consent, readRun } from './runs.mjs';
import { permission, replace } from './permissions.mjs';
import { publication, progress, resume, thread } from './recovery.mjs';
import { reserve, syncLocal } from './archive.mjs';
import { plan, statistics, experiment, notice, logSummary } from './review.mjs';
import { reconcile, publicationGate } from './findings.mjs';
import { autonomy } from './interruptions.mjs';

const input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
const commands = {
  group: () => groupDecision(input),
  debt: () => saveDebt(input),
  next: () => nextGroup(input),
  check: () => ({ ...policy(input.config), experiments: modes(input.config, input.overrides) }),
  consent: () => consent(input),
  permission: () => permission(input),
  publication: () => publication(input),
  progress: () => progress(input),
  thread: () => thread(input),
  resume: () => resume(input),
  schedule: () => {
    const saved = input.manifest && JSON.parse(readFileSync(input.manifest, 'utf8'));
    return advance({ ...input, limit: input.config?.max_parallel ?? input.limit,
      experiments: saved?.experiments ?? modes(input.config, input.overrides) });
  },
  start: () => startRun(input.config.archive?.enabled ? input.config.archive.repo ?? input.root : input.root, input),
  save: () => record(input.manifest, input),
  reserve: () => {
    if (input.round?.partial || input.phase === 'prevalidate' || input.comparison)
      throw Error('A complete working review is required');
    const settings = policy(input.config);
    const { manifest, round } = input;
    const state = manifest && readRun(manifest, round.run);
    if (state && state.settings.sync !== settings.sync) throw Error('Archive setting changed');
    const repo = input.config.archive?.repo;
    const access = settings.sync && state && repo && consent({ manifest, run: round.run, repo });
    if (!settings.sync || access?.local) {
      const result = reserve(null, { ...settings, sync: false }, round);
      if (state && result.sync === 'SYNCED') {
        state.ids = { ...state.ids, ...result.ids };
        replace(manifest, state);
      }
      return result;
    }
    if (!access?.allowed)
      return { sync: 'PENDING', publication: 'PENDING', reason: 'REGISTRY_CONSENT_REQUIRED' };
    return checkpoint(manifest, {}, stored => reserve(repo, stored, round));
  },
  sync: () => {
    if (input.request) throw Error('Use reserve for registry writes');
    if (!input.files?.length) return checkpoint(input.manifest, input);
    if (input.comparison || input.filesApproved !== true) throw Error('Separate file approval required');
    return checkpoint(input.manifest, input, settings =>
      syncLocal(input.config?.archive?.repo ?? input.repo, settings, null, input.files));
  },
  plan: () => input.explain ? selection(input) : plan(input),
  notice: () => notice(input),
  log: () => logSummary(input),
  reconcile: () => reconcile(input.rounds, input.ids),
  gate: () => publicationGate(input),
  statistics: () => statistics(input.observations, input.turns, input.reads, input.rates, input.changes, input),
  autonomy: () => autonomy(input.records),
  experiment,
};
if (!Object.hasOwn(commands, input.action)) throw Error('Unknown action');
console.log(JSON.stringify(commands[input.action]()));
