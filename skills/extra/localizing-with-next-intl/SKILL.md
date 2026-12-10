---
name: localizing-with-next-intl
description: Use when adding or editing user-facing text, locale routing, the language switcher, message catalogs, or any i18n in this app (next-intl, locales en/ru). Triggers include hardcoded UI strings, mixed RU/EN copy, `<html lang>`, NEXT_LOCALE cookies, locale-aware links/redirects, and `messages/*.json`.
metadata:
  type: reference
  author: mybit
  version: "1.0"
---

# Localizing with next-intl (this app)

i18n here is **next-intl on the App Router**, locales `['en', 'ru']`, default `en`. This skill captures the project-specific decisions and the landmines that aren't obvious from the docs. Read the [next-intl docs](https://next-intl.dev/docs) for the actual APIs — they are the source of truth and your training data lags the v4 API.

Rationale and full plan live in `openspec/changes/add-i18n-ru-en/` (design.md → Decisions, Risks).

## The one rule you cannot guess: locale lives in the URL, never a cookie

Firebase App Hosting (Cloud CDN) **strips every cookie except `__session`** before the request reaches Cloud Run. So `NEXT_LOCALE` / any locale cookie never arrives server-side, and `localStorage` is invisible to the server. The locale carrier is the **URL path segment** (`/wallets` = EN, `/ru/wallets` = RU), read from the `[locale]` segment.

Reaching for a cookie or `localStorage` as the source of truth will appear to work locally and silently break in production. Don't.

## Quick reference

| Concern | Decision |
|---|---|
| Locales / default | `['en', 'ru']` / `en` |
| Prefix strategy | `localePrefix: 'as-needed'` — EN unprefixed (`/wallets`), RU under `/ru/wallets` |
| Detection | `localeDetection: false` — root + unprefixed paths are ALWAYS EN, no auto-redirect |
| Locale carrier | URL `[locale]` segment (NOT cookie/localStorage — see above) |
| Edge seam | `src/proxy.ts` (Next 16 renamed `middleware` → `proxy`), matcher excludes `/api`, `/_next`, static |
| Messages | `messages/en.json` = source of truth, `messages/ru.json` mirrors keys |
| Server strings | `getTranslations` (async) |
| Client strings | `useTranslations` under `NextIntlClientProvider` |

## `[locale]` setup invariants (per next-intl docs)

When touching `app/[locale]/layout.tsx` or the request config, keep all of these — skipping them is the usual source of bugs:

- Layout **validates the param**: `if (!hasLocale(routing.locales, locale)) notFound();` — otherwise `/xx/...` renders `<html lang="xx">` with fallback text instead of a 404.
- Layout sets `<html lang={locale}>` (the old hardcoded `lang="en"` is gone).
- **Static rendering:** add `generateStaticParams` (from `routing.locales`) and call `setRequestLocale(locale)` in layouts and statically-rendered pages. Without it next-intl forces fully dynamic rendering. Pages behind auth that read the session/Firestore are dynamic on purpose — leave `setRequestLocale` off those.
- Request config (`getRequestConfig`) reads `await requestLocale` (can be `undefined`) and falls back: `hasLocale(...) ? requested : routing.defaultLocale`.

## Navigation MUST be locale-aware

Use the wrappers from the next-intl navigation module — **NOT** `next/link` or `redirect` from `next/navigation`. The plain ones drop the prefix and bounce an RU user to the unprefixed EN path.

- Links → `Link` from the navigation module (note: Mantine `component={Link}` still requires `'use client'`).
- Server redirects → locale-aware `redirect` (the `next/navigation` one is NOT locale-aware).
- `revalidatePath` → pass the locale form (`/[locale]/wallets`), or RU paths never revalidate after a mutation.

## Message catalog conventions

- Keys are **semantic, nested, namespaced by feature** (`nav.*`, `wallets.*`) plus `common.*` for shared strings (cancel/save/delete/add).
- Parametrize with **named placeholders** — never concatenate translated fragments (no `"Нажмите «" + label + "»"` Frankenstein phrases).
- Edit `en.json` first (source of truth), then mirror the key into `ru.json`.

## Tests

`@test-utils` wraps the tree in `NextIntlClientProvider` with EN messages (alongside the shared `MantineProvider`). Components using `useTranslations` render in tests, and assertions go against the **English** defaults — not the old Russian strings.

## Common mistakes

- Storing locale in a cookie / `localStorage` → broken under Cloud CDN. Use the URL.
- `next/link` or `next/navigation` `redirect` in a localized surface → locale prefix dropped.
- Forgetting `setRequestLocale` / `generateStaticParams` → routes silently go fully dynamic.
- Hardcoding `<html lang="en">` or skipping the `hasLocale` → `notFound()` guard.
- `revalidatePath('/wallets')` without the `[locale]` form → RU stays stale.
- Concatenating strings around a translated label instead of an ICU placeholder.
