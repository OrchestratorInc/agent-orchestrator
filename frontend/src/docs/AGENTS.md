# AGENTS.md: public manual

Rules for https://docs.orchestrator.inc. Readers use Orchestrator; they don't work on it.

## Writing

- One page does one job. If a page needs a second topic, give it its own page and link to it.
- Say what to do first. Put rare cases in an accordion at the end, or leave them out.
- Keep paragraphs to three sentences. Use a table or a list for anything with conditions.
- Write "agent", not "harness". Write "Orchestrator", not "the daemon". Internals belong in `content/architecture.mdx`.
- Explain a thing once and link to it everywhere else.
- Describe what the product does now. Old versions belong in `content/migration.mdx` and `content/changelog.mdx`.
- Keep test notes and "not verified" remarks out of the manual. They go in `docs/documentation-coverage.md`.
- Copy button and setting names exactly from `frontend/src/renderer/i18n/en.json`, in bold.
- Don't document something before a stable release includes it.

Full flag lists, JSON fields and task states belong in the `using-ao` skill and the generated command reference, not in a guide.

## Changing pages

- Moving or removing a page needs an entry in `scripts/redirects.mjs`. The website links to many of these URLs.
- `index`, `quickstart` and `installation` also exist in Japanese and Chinese. Change all three, then run `npm run check:i18n`.
- New sidebar section names need an entry in `src/i18n/ui-messages.ts` and a translation in every `locales/*/messages.po`.
