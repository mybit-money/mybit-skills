# mybit-skills

Agent skills for mybit projects (Next.js + Mantine + Firebase), packaged as one plugin for Claude Code and Codex. Other agents can install the same skills with `npx skills`.

| Skill | What it does |
| --- | --- |
| `review` | Reviews a branch or commit range into `CODE-REVIEW.md` |
| `review-fix` | Validates and closes open items in `CODE-REVIEW.md` |
| `review-fix-auto` | Closes every open section of `CODE-REVIEW.md` in one unattended run |

## Install

Pick one route per agent: installing both gives you every skill twice.

```bash
# Claude Code — skills appear as /mybit-skills:review and so on
claude plugin marketplace add mybit-money/mybit-skills
claude plugin install mybit-skills@mybit

# Codex
codex plugin marketplace add mybit-money/mybit-skills
codex plugin add mybit-skills@mybit

# Other agents (copies editable files into your project)
npx skills@latest add mybit-money/mybit-skills --skill review --skill review-fix --skill review-fix-auto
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

- `skills/mybit-dev/` — skills shipped in the plugin. Each needs an entry in `.claude-plugin/plugin.json`.
- `skills/extra/` — public, not in the plugin.
