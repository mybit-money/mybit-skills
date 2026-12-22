import { readFileSync } from 'node:fs';
import { startRun, record, policy, checkpoint } from './runs.mjs';
import { syncLocal } from './archive.mjs';
import { plan, statistics, experiment } from './review.mjs';

const input = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
const commands = {
  check: () => policy(input.config),
  start: () => startRun(input.root, input),
  save: () => record(input.manifest, input),
  sync: () => checkpoint(input.manifest, input, settings =>
    syncLocal(input.repo, settings, input.request, input.files)),
  plan: () => plan(input),
  statistics: () => statistics(input.observations, input.turns, input.reads),
  experiment,
};
if (!Object.hasOwn(commands, input.action)) throw Error('Unknown action');
console.log(JSON.stringify(commands[input.action]()));
