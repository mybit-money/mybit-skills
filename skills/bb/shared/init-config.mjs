import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const root = process.argv[2];
if (!root || !isAbsolute(root) || !lstatSync(root).isDirectory()) {
  throw new Error('Укажи абсолютный путь к корню рабочего проекта.');
}

const defaults = readFileSync(new URL('./orchestrator.yaml', import.meta.url), 'utf8');
const template = [
  '# Настройки bb-orchestrate и bb-review для этого проекта.',
  '# Раскомментируй только нужные параметры и их родительские ключи.',
  '# Остальные значения наследуются из mybit-skills.',
  '# skills_root: ../mybit-skills/skills/mybit-dev',
  ...defaults.trimEnd().split(/\r?\n/).map(line => '# ' + line),
  '',
].join('\n');

const dir = join(root, '.bb');
const file = join(dir, 'orchestrator.yaml');
mkdirSync(dir, { recursive: true });
if (!lstatSync(dir).isDirectory()) {
  throw new Error('Ожидается обычная папка .bb внутри проекта.');
}
try {
  writeFileSync(file, template, { flag: 'wx' });
  console.log('Создан шаблон', file);
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('Уже существует, оставлен без изменений', file);
}
