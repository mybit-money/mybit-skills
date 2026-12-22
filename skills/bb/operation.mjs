import { readFileSync } from 'node:fs';
import { startRun, record, policy, checkpoint } from './runs.mjs';
import { reserve, syncLocal } from './archive.mjs';
import { plan, statistics, experiment, notice, logSummary } from './review.mjs';
import { reconcile, publicationGate } from './findings.mjs';

const input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
const commands = {
  check: () => policy(input.config),
  start: () => startRun(input.config.archive?.enabled ? input.config.archive.repo ?? input.root : input.root, input),
  save: () => record(input.manifest, input),
  reserve: () => {
    const settings = policy(input.config);
    const run = () => reserve(input.config.archive?.repo ?? input.repo, settings, input.round);
    if (!settings.sync || !input.manifest) return run();
    return checkpoint(input.manifest, {}, stored => {
      if (!stored.sync) throw Error('Archive setting changed');
      return run();
    });
  },
  sync: () => checkpoint(input.manifest, input, settings =>
    syncLocal(input.config?.archive?.repo ?? input.repo, settings, input.request, input.files)),
  plan: () => plan(input),
  notice: () => notice(input),
  log: () => logSummary(input),
  reconcile: () => reconcile(input.rounds, input.ids),
  gate: () => publicationGate(input),
  statistics: () => statistics(input.observations, input.turns, input.reads, input.rates, input.changes),
  experiment,
};
if (!Object.hasOwn(commands, input.action)) throw Error('Unknown action');
console.log(JSON.stringify(commands[input.action]()));
