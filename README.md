# mybit-skills

Agent skills for mybit projects (Next.js + Mantine + Firebase), packaged as one plugin for Claude Code and Codex. Other agents can install the same skills with `npx skills`.

| Skill | What it does |
| --- | --- |
| `review` | Reviews a branch or commit range into `CODE-REVIEW.md` |
| `review-fix` | Validates and closes open items in `CODE-REVIEW.md` |
| `review-fix-auto` | Closes every open section of `CODE-REVIEW.md` in one unattended run |
| `release-notes` | Collects changes and metrics for a period into `RELEASE-NOTES.md` |
| `localizing-with-next-intl` | next-intl decisions and pitfalls for App Router apps |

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
npx skills@latest add mybit-money/mybit-skills
```

## Layout

Skills live in bucket folders under `skills/`. Only the skills listed in `.claude-plugin/plugin.json` ship in the plugin, so every new skill needs an entry there.
