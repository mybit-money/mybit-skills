# mybit-skills

Agent skills for mybit projects (Next.js + Mantine + Firebase), packaged as one plugin for Claude Code and Codex.

## Сравнение скилов ревью

В этой ветке `old-*` сохраняют прежний процесс с новыми именами. Скилы `bb-*` можно вызывать вручную или поручать агентам в bb. Модель, reasoning и число раундов выбирает координатор.

| Задача | Старая версия | Новая версия | Что изменилось |
| --- | --- | --- | --- |
| Ревью в файл | [old-review](skills/mybit-dev/old-review/SKILL.md) | [bb-review-to-file](skills/mybit-dev/bb-review-to-file/SKILL.md) | Обновляет отчёт с сохранением ответов. Коммит по запросу |
| Ревью в PR | — | [bb-review-to-gh](skills/mybit-dev/bb-review-to-gh/SKILL.md) | Публикует замечания и сводку. При повторном запуске принимает исправления |
| Разбор с владельцем | [old-review-fix](skills/mybit-dev/old-review-fix/SKILL.md) | [bb-review-fix](skills/mybit-dev/bb-review-fix/SKILL.md) | Берёт открытые пункты из PR или файла за один проход. Собирает вопросы вместе |
| Автономный разбор | [old-review-fix-auto](skills/mybit-dev/old-review-fix-auto/SKILL.md) | [bb-review-fix-auto](skills/mybit-dev/bb-review-fix-auto/SKILL.md) | Один проход без вложенного оркестратора. Разрешения на push и публикацию задаются отдельно |

Общие правила для новых скилов — [как искать замечания](skills/mybit-dev/shared/review.md), [как их разбирать](skills/mybit-dev/shared/receiving.md), [обсуждения GitHub](skills/mybit-dev/shared/github.md) и [формат файла](skills/mybit-dev/shared/file.md).

### Пример одного раунда в bb

1. **Reviewer** — `mybit-skills:bb-review-to-gh <URL PR>`. Проверь текущий head и опубликуй отчёт на русском. Код не меняй.
2. **Worker** при `CHANGES_REQUESTED` — `mybit-skills:bb-review-fix-auto <URL PR>`. Проверь замечания, исправь подтверждённые, отправь изменения в ветку PR и ответь по каждому пункту. Оставь обсуждения открытыми.
3. **Reviewer** при `READY_FOR_REVIEW` — `mybit-skills:bb-review-to-gh <URL PR>`. Проверь новый head и ответы, закрой подтверждённые обсуждения своего цикла и опубликуй итоги.

При `CLEAN` на актуальном SHA координатор завершает ревью без merge. При `NEEDS_OWNER` или `BLOCKED` он передаёт вопрос или причину остановки владельцу. Если остались замечания, повторяет шаги 2–3 в пределах лимита раундов.

Для старого отчёта в общей ленте PR можно начать сразу с `mybit-skills:bb-review-fix <URL PR>`. Переносить его в файл не нужно.

## Install

The marketplace commands below install the published branch. For this draft, keep the full plugin tree together. The bb skills read sibling files under `skills/mybit-dev/shared/`, so copying one skill folder alone is insufficient.

```bash
# Claude Code
claude plugin marketplace add mybit-money/mybit-skills
claude plugin install mybit-skills@mybit

# Codex
codex plugin marketplace add mybit-money/mybit-skills
codex plugin add mybit-skills@mybit
```

## Updating

The plugin has no version, so an installed copy follows the latest commit once you refresh the catalog:

```bash
# Claude Code — then restart the session
claude plugin marketplace update mybit
claude plugin update mybit-skills@mybit   # --scope project if a repo enables it in .claude/settings.json

# Codex
codex plugin marketplace upgrade mybit

# npx skills
npx skills update
```

## Extra skills

`skills/extra/` holds public skills that are not part of the plugin. They are tied to how mybit projects are built and may not fit yours. Install one by name:

```bash
npx skills@latest add mybit-money/mybit-skills --skill localizing-with-next-intl
```

| Skill | What it does |
| --- | --- |
| `localizing-with-next-intl` | next-intl decisions and pitfalls for App Router apps on Firebase App Hosting |

## Layout

- `skills/mybit-dev/` — each public skill has an entry in `.claude-plugin/plugin.json`. Shared instructions live under `shared/`.
- `skills/extra/` — public, not in the plugin.
