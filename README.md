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

## Параллельное ревью в bb

Передай [промпт координатора](prompts/bb-openspec.md) отдельному треду в `mybit-home`. В начале промпта можно задать provider, model и reasoning для каждой роли и направления. Для черновика используется локальная папка скилов из соседнего клона. Установленный плагин обновлять не требуется.

1. Координатор фиксирует версии и [основания решений](skills/mybit-dev/shared/intent.md), выбирает применимые направления и создаёт независимые треды с [единым форматом ответа](skills/mybit-dev/shared/dimension.md).
2. [bb-review-validate](skills/mybit-dev/bb-review-validate/SKILL.md) сверяет покрытие, объединяет дубли и пытается опровергнуть каждую находку.
3. Reviewer собирает один отчёт. При `required` координатор возвращает работу Worker в пределах поручения, затем организует перепроверку. `ask` требует решения владельца. `recommended` и `optional` сами по себе не запускают новый раунд.

| Направление | Что проверяет |
| --- | --- |
| [bb-review-correctness](skills/mybit-dev/bb-review-correctness/SKILL.md) | Граничные случаи, регрессии, повторы |
| [bb-review-spec](skills/mybit-dev/bb-review-spec/SKILL.md) | OpenSpec, объём этапа, совместимость PR |
| [bb-review-standards](skills/mybit-dev/bb-review-standards/SKILL.md) | Правила проекта и границы ответственности |
| [bb-review-lean](skills/mybit-dev/bb-review-lean/SKILL.md) | Польза упрощений и назначение абстракций на примере SigningProvider |
| [bb-review-security](skills/mybit-dev/bb-review-security/SKILL.md) | Права, секреты, подписи и данные |
| [bb-review-performance](skills/mybit-dev/bb-review-performance/SKILL.md) | Нагрузка, запросы и стоимость |
| [bb-review-ui](skills/mybit-dev/bb-review-ui/SKILL.md) | Поведение интерфейса и доступность |
| [bb-review-tests](skills/mybit-dev/bb-review-tests/SKILL.md) | Способность тестов обнаружить регрессию |

Для точечной проверки вызови одно направление, например `mybit-skills:bb-review-lean <URL PR>`. Оно отвечает в чат без публикации. Прямой вызов `bb-review-to-gh` или `bb-review-to-file` сохраняет режим одного ревьюера.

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
