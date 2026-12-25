import { groupDecision, nextGroup, saveDebt } from './group.mjs';
import { modes, advance, selection } from './schedule.mjs';
import { readFileSync } from 'node:fs';
import { startRun, record, policy, checkpoint, consent } from './runs.mjs';
import { reserve, syncLocal } from './archive.mjs';
import { plan, statistics, experiment, notice, logSummary } from './review.mjs';
import { reconcile, publicationGate } from './findings.mjs';

const input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
const commands = {
  group: () => groupDecision(input),
  debt: () => saveDebt(input),
  next: () => nextGroup(input),
  check: () => ({ ...policy(input.config), experiments: modes(input.config, input.overrides) }),
  consent: () => consent(input),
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
    const run = () => reserve(input.config.archive?.repo ?? input.repo, settings, input.round);
    if (!settings.sync) return run();
    if (!input.manifest || !input.config.archive.repo || !consent({ manifest: input.manifest,
      run: input.round.run, repo: input.config.archive.repo }).allowed)
      return { sync: 'PENDING', publication: 'PENDING', reason: 'REGISTRY_CONSENT_REQUIRED' };
    return checkpoint(input.manifest, {}, stored => {
      if (!stored.sync) throw Error('Archive setting changed');
      return run();
    });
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
  experiment,
};
if (!Object.hasOwn(commands, input.action)) throw Error('Unknown action');
console.log(JSON.stringify(commands[input.action]()));
