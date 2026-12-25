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

Общие правила для новых скилов — [как оценивать замечания](skills/mybit-dev/shared/findings.md), [как собирать итог](skills/mybit-dev/shared/review.md), [как их разбирать](skills/mybit-dev/shared/receiving.md), [обсуждения GitHub](skills/mybit-dev/shared/github.md) и [формат файла](skills/mybit-dev/shared/file.md).

## Параллельное ревью в bb

В треде bb из `mybit-home` доступны два сценария после подключения пользовательских скилов.

```text
/bb-orchestrate Продолжи реализацию OpenSpec
```

**Команда по умолчанию мержит PR и продолжает работу до конца выбранного change.** Каждая группа проходит реализацию, push, независимое ревью и при необходимости исправления с перепроверкой. Если change неоднозначен, добавь его имя. Для запуска не нужны `init` и проектный YAML.

Если видны несколько групп, координатор один раз даёт 20 секунд на выбор. «Да» или отсутствие ответа сохраняет автоматический режим. «Нет» и `--once` ограничивают запуск одной группой с мержем. Чтобы проверить результат лично, попроси «остановись до мержа».

Координатор проверяет приёмку и актуальные версии всех PR. Открытые P0/P1, вопросы владельцу и неуспешные обязательные проверки останавливают мерж. Остаточные подтверждённые P2 сохраняются в [«Наследстве»](skills/bb/shared/continuous.md#наследство) по capability в `openspec/debt/` и остаются там после архивации. Автоматического разбора долга нет.

| Команда | Граница работы |
| --- | --- |
| [`/bb-orchestrate`](skills/bb/bb-orchestrate/SKILL.md) | Реализация одного change по группам или разбор существующих PR без автоматического мержа |
| [`/bb-review`](skills/bb/bb-review/SKILL.md) | Один параллельный раунд без исправлений. По умолчанию отчёт в чат |

См. [примеры запуска](prompts/bb-openspec.md), [настройки моделей](skills/bb/shared/orchestrator.yaml), [запуск тредов](skills/bb/shared/coordination.md) и [порядок раунда](skills/bb/shared/review.md).

Один запуск сохраняет тред координатора, манифест при включённых артефактах, сквозные номера раундов и реестр замечаний. У каждой группы связанных PR свои Worker и Reviewer. Они продолжают работу в своих тредах между раундами этой группы. Validator и направления начинают с чистого контекста в каждом новом раунде или плане. Отдельный `/bb-review` работает без Worker.

1. Координатор фиксирует версии и [основания решений](skills/mybit-dev/shared/intent.md), выбирает применимые направления и создаёт независимые треды с [единым форматом ответа](skills/mybit-dev/shared/dimension.md).
2. [bb-review-validate](skills/mybit-dev/bb-review-validate/SKILL.md) сверяет покрытие, объединяет дубли и пытается опровергнуть каждую находку.
3. Reviewer собирает один отчёт. При `required` координатор возвращает работу Worker в пределах поручения, затем организует перепроверку. В реализации OpenSpec допустимые к переносу P2 можно сохранить с исходным ID без исправления. `ask` требует решения владельца. `recommended` и `optional` сами по себе не запускают новый раунд.

Диспетчер первым запускает выбранные Security, Correctness и Spec. Ранний разбор Validator и параллельная подготовка Reviewer по умолчанию выключены. [Режимы A–D](skills/bb/shared/comparison.md) можно сравнить на закреплённых версиях. [Локальные артефакты](skills/bb/shared/artifacts.md) и архив включаются отдельно.

### V4 · Разрешение проекта и восстановление

При включённом архиве выбери срок [согласия на реестр ID](skills/bb/shared/registry.md). Разовое разрешение действует до конца запуска. Проектное действует до отзыва в обоих скилах на этой машине. Если к первой регистрации ответа нет, весь запуск работает с локальными ID вида `LOCAL-TEST-0001`. Их можно использовать для «Наследства». На разных машинах локальные номера могут совпасть.

| Команда | Действие |
| --- | --- |
| `/bb-orchestrate registry status` | Посмотреть проект и основание разрешения |
| `/bb-orchestrate registry grant` | Подтвердить разрешение до отзыва |
| `/bb-orchestrate registry revoke` | Отозвать разрешение проекта, в том числе для последующих регистраций текущих запусков на этом основании |

Те же команды доступны у `/bb-review`. Решение хранится вне репозитория в каталоге данных bb, обычно `~/.bb/mybit/permissions/<project>.json`. Разрешение касается только метаданных регистрации и счётчиков в приватной ветке `mybit-money/mybit-review:data`. Файлы, публикация в GitHub, мерж и системные разрешения согласуются отдельно.

После прерывания попроси [возобновить прежний запуск](skills/bb/shared/recovery.md) в том же треде или укажи манифест. Координатор проверит результаты тредов, версии PR, ссылки на опубликованные замечания и подтверждённые мержи. После потери ответа он отправит только недостающие сообщения, если сможет проверить всю историю и завершение предыдущей попытки. При выключенных артефактах исходный тред нужен для восстановления.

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

### Подключение пользовательских скилов bb

В Windows из корня клона `mybit-skills` один раз создай ссылки для двух команд. Существующие регистрации с теми же именами сначала проверь через `bb skill list`.

```powershell
foreach ($name in 'bb-orchestrate', 'bb-review') {
    $target = (Resolve-Path -LiteralPath "skills/bb/$name").Path
    New-Item -ItemType Junction -Path "$HOME/.bb/skills/$name" -Target $target
}
bb skill list
```

Открой новый тред. Для этого варианта нужен локальный клон `mybit-skills` на той же машине и на ветке, содержащей скилы. bb загружает две точки входа. Они читают остальные инструкции из клона по абсолютным путям, поэтому не зависят от расположения кеша провайдера. Смена ветки меняет доступные инструкции. Обычный плагин Claude Code или Codex для запуска этих команд не требуется.

### Настройки проекта

Без `.bb/orchestrator.yaml` действуют [общие настройки](skills/bb/shared/orchestrator.yaml). При запуске скил показывает краткую сводку и один раз за тред подсказывает, как создать файл. Обычный запуск ничего не записывает в конфигурацию.

| Команда | Результат |
| --- | --- |
| `/bb-orchestrate init` или `/bb-review init` | Создаёт закомментированный шаблон в рабочем проекте через Node.js. Существующий файл сохраняет |
| `/bb-orchestrate config` или `/bb-review config` | Показывает итоговые настройки всех ролей и проверяет модели и reasoning через bb. Работает без записи |

Оба режима завершаются без запуска агентов. Для изменения одной настройки раскомментируй только нужное поле и его родительские ключи. При другой структуре клонов укажи `skills_root` относительно корня рабочего проекта. Пример для изменения модели Lean и числа параллельных проверок

```yaml
skills_root: ../mybit-skills/skills/mybit-dev
dimensions:
  lean: {model: gpt-6.3-astra}
max_parallel: 2
```

### Статистика ревью

В V4 отчёт обоих скилов показывает причины остановок, длительность простоя и кто возобновил работу. Время параллельной работы исключается. Помимо отмеченных координатором остановок учитываются интервалы от минуты без активных ходов. Ошибки ролей и повторы BB показаны отдельно. По локальной истории можно [сравнить долю автономных запусков](skills/bb/shared/metrics.md#итоги).

По умолчанию координатор собирает время, токены и долю кеша по ходам дочерних агентов, а по направлениям ещё и результаты независимой проверки находок. В чате видны стадии, раунды и отдельные проверки. Расход самого координатора в сумму токенов не входит. Время параллельных проверок учитывается отдельно от суммы длительностей. При неполных данных о расходе выводится `N/A`.

Для [сбора статистики](skills/bb/shared/metrics.md) нужен Node.js 22+ и доступ к локальному журналу bb. По умолчанию история включена и хранится вне git в `~/.bb/thread-storage/<координатор>/review-metrics/<run>.jsonl`. Там сохраняются параметры ролей, идентификаторы, время, счётчики и количество вердиктов. Тексты проверок и команд не сохраняются.

При `metrics.save_history: false` подробные измерения остаются в памяти. Если включены артефакты, в Markdown-отчёте можно сохранить итоговые показатели. Отдельный журнал и файл метрик не создаются. Чтобы полностью отключить сбор, задай `metrics.enabled: false`.

В `.bb/orchestrator.yaml` можно переопределить любой из параметров.

```yaml
metrics:
  enabled: true
  show_summary: true
  show_breakdown: true
  save_history: true
  publish_to_pr: false
```

Проверка расчётов и диспетчера — `node --test skills/bb/shared/*.test.mjs`.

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

- `skills/bb/` — native bb coordinators, settings and thread lifecycle rules.
- `skills/mybit-dev/` — each public skill has an entry in `.claude-plugin/plugin.json`. Shared instructions live under `shared/`.
- `skills/extra/` — public, not in the plugin.
