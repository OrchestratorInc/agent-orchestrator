# Docs and site pages to update

Which public pages state a product fact, and where their copy lives. The rule that uses this map is in [AGENTS.md](../AGENTS.md#docs-and-orchestratorinc-pages).

Check every row a change touches in both tables. The rows name the main pages, so also search `README.md` and `frontend/src/docs/content/` for the old fact. A removed or renamed feature counts: reword or delete the claim.

## Docs

https://docs.orchestrator.inc. Where a page has `.ja` and `.zh-CN` versions, update them too.

| If the change touches | Update |
| --- | --- |
| Product overview | [index.mdx](../frontend/src/docs/content/index.mdx) |
| Install, platforms, first run | [installation.mdx](../frontend/src/docs/content/installation.mdx), [platforms.mdx](../frontend/src/docs/content/platforms.mdx), [quickstart.mdx](../frontend/src/docs/content/quickstart.mdx) |
| Setup by a coding agent (`ao setup`, `ao task`) | [agent-setup.mdx](../frontend/src/docs/content/agent-setup.mdx), [guides/agent-setup.mdx](../frontend/src/docs/content/guides/agent-setup.mdx) |
| `ao` CLI | [cli/index.mdx](../frontend/src/docs/content/cli/index.mdx) ([cli/commands.mdx](../frontend/src/docs/content/cli/commands.mdx) is generated) |
| Project settings and config files | [configuration/index.mdx](../frontend/src/docs/content/configuration/index.mdx), [configuration/projects.mdx](../frontend/src/docs/content/configuration/projects.mdx) |
| Mobile app, pairing, tunnel, Tailscale | [configuration/remote-access.mdx](../frontend/src/docs/content/configuration/remote-access.mdx), [platforms.mdx](../frontend/src/docs/content/platforms.mdx) |
| Cloud, plans, bring-your-own compute | [guides/cloud.mdx](../frontend/src/docs/content/guides/cloud.mdx), [guides/byo-compute.mdx](../frontend/src/docs/content/guides/byo-compute.mdx) |
| Supported agents, agents per role | [plugins/agents/](../frontend/src/docs/content/plugins/agents/), [guides/per-role-agents.mdx](../frontend/src/docs/content/guides/per-role-agents.mdx) |
| Trackers, SCM, notifiers, runtimes, terminals, workspaces | [plugins/index.mdx](../frontend/src/docs/content/plugins/index.mdx) and the matching folder under [plugins/](../frontend/src/docs/content/plugins/) |
| Reactions, automations, CI recovery, reviews | [configuration/lifecycle-automation.mdx](../frontend/src/docs/content/configuration/lifecycle-automation.mdx), [guides/reactions.mdx](../frontend/src/docs/content/guides/reactions.mdx), [guides/ci-recovery.mdx](../frontend/src/docs/content/guides/ci-recovery.mdx), [guides/review-loop.mdx](../frontend/src/docs/content/guides/review-loop.mdx) |
| Session import, moving from another tool or the npm CLI | [guides/import-sessions.mdx](../frontend/src/docs/content/guides/import-sessions.mdx), [guides/migrate-from-conductor.mdx](../frontend/src/docs/content/guides/migrate-from-conductor.mdx), [migration.mdx](../frontend/src/docs/content/migration.mdx) |
| Desktop app screens and workflows | [dashboard.mdx](../frontend/src/docs/content/dashboard.mdx), [examples.mdx](../frontend/src/docs/content/examples.mdx), [guides/artifacts.mdx](../frontend/src/docs/content/guides/artifacts.mdx), [guides/side-chats.mdx](../frontend/src/docs/content/guides/side-chats.mdx), [guides/session-forks.mdx](../frontend/src/docs/content/guides/session-forks.mdx), [guides/multi-project.mdx](../frontend/src/docs/content/guides/multi-project.mdx), [guides/parallel-issues.mdx](../frontend/src/docs/content/guides/parallel-issues.mdx) |
| How the daemon and app fit together | [architecture.mdx](../frontend/src/docs/content/architecture.mdx) |
| Errors, known issues, common questions | [troubleshooting.mdx](../frontend/src/docs/content/troubleshooting.mdx), [faq.mdx](../frontend/src/docs/content/faq.mdx) |
| A stable release | [changelog.mdx](../frontend/src/docs/content/changelog.mdx) |

## orchestrator.inc

The copy is in the private `OrchestratorInc/ao-landing` repository.

| If the change touches | Pages | Copy |
| --- | --- | --- |
| A headline feature, or one moving from nightly to stable | Home hero and features, `/llms.txt`, `/llms-full.txt`, `/index.md`, `/agents.md` | `ao-landing/src/lib/product.ts`, `ao-landing/src/app/components/{HeroSection,FeaturesSection}/` |
| Supported agents, platforms, store links, taglines | Every page | `ao-landing/packages/shared/src/constants.ts` |
| Anything the home FAQ answers | Home FAQ, `/llms.txt`, `/llms-full.txt`, `/index.md` | `ao-landing/src/app/components/FAQSection/constants.ts` |
| Plans, prices, limits, billing, offers | Home pricing, `/upgrade`, `/refunds`, `/spawn` | `ao-landing/src/lib/pricing.ts`, `ao-landing/src/lib/pricing-messages.ts`, `ao-landing/src/app/components/PricingSection/constants.ts`, `ao-landing/src/app/[lang]/refunds/page.tsx`, `ao-landing/src/lib/spawn.ts` |
| Mobile app, pairing, remote access, keep-awake | `/mobile` | `ao-landing/src/lib/mobile.ts` |
| Install steps, versions, release assets | `/download`, `/install.md` | `ao-landing/src/lib/install.ts`, `ao-landing/src/lib/releases.ts`, `ao-landing/src/app/[lang]/download/page.tsx` |
| `scripts/install.sh` | `/cli/install.sh` | `ao-landing/public/cli/install.sh`, a byte-identical copy |
| Import from another tool | `/migrate/<tool>` and its `.md` twin | `ao-landing/src/lib/migrate-*.ts`, `ao-landing/src/app/[lang]/migrate/` |
| Anything a comparison states about Orchestrator | `/compare`, `/compare/<slug>` | `ao-landing/content/compare/*.mdx` |
| Team, admin, SSO, policy, audit | `/enterprise`, `/waitlist` | `ao-landing/src/app/[lang]/enterprise/page.tsx`, `ao-landing/src/app/[lang]/waitlist/page.tsx` |
| Data collected or sent, telemetry, accounts | `/privacy` | `ao-landing/src/app/[lang]/privacy/page.tsx` |
| Share links, deep links, sign-in and billing returns | `/s`, `/artifact`, `/open/session`, `/open/project`, `/app/auth/return`, `/billing/return` | `ao-landing/src/lib/session-share.ts`, `ao-landing/src/lib/artifact-share.ts`, `ao-landing/src/lib/app-auth-return.ts`, `ao-landing/src/lib/billing-return.ts` |
| Help and contact routes | `/support` | `ao-landing/src/app/[lang]/support/page.tsx` |

`/changelog` is drafted weekly from merged PRs, so leave it out. Blog, hackathon and testimonial pages are dated or quoted, so they stay as written.

## When no page fits

Propose a new one. Add a docs page in the same PR, under `frontend/src/docs/content/` with its entry in the folder's `meta.json`. Describe a site page in the PR's Site impact list, named like the existing ones (`/mobile`, `/migrate/<tool>`).
