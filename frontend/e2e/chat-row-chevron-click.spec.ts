import { expect, test, type Locator, type Page } from "@playwright/test";
import { formatArtifactCommentBatch } from "../src/shared/artifact-comment-batch";
import { installFakeAgent } from "./support/fake-bridge";

// The PR, artifact-comment and review lines in chat open from a transparent
// button laid over the whole line. An open line turns its chevron, and a
// transformed element paints above an earlier positioned sibling, so the
// chevron must let clicks through or it stops closing the line. jsdom does no
// hit-testing, so only a real browser click on the chevron catches this.

// Lines open and close without animating, so the next line is where it was
// measured; an open chevron is still turned.
test.use({ contextOptions: { reducedMotion: "reduce" } });

const sessionId = "chat-row-chevron-click";
const now = "2026-12-05T20:15:12Z";
const PR = 'PR #9862 "fix: something" (ao/fix → main)';
const PR_URL = "https://github.com/o/r/pull/9862";

const ciFailing = [
	`CI is failing on ${PR}.`,
	"",
	"Failed: go / lint (failed)",
	"Failure URL: https://github.com/o/r/actions/runs/1/job/2",
	"",
	"Failed: ci-ok (failed)",
	"",
	"Use the included log tail and failure URL first; fetch full CI logs only if you need additional context. Fix the issues and push again.",
	`PR: ${PR_URL}`,
].join("\n");

const reviewDone = [
	"AO review done: approved",
	`PR: ${PR_URL}`,
	"Reviewed commit: e75989f40d3ad4bed6a792ed064bfd7ea2573eff",
	"Run: run-1",
	"Reviewer: claude-code (model claude-opus-5-5)",
	"Inline comments observed: 0",
].join("\n");

const artifactComments = formatArtifactCommentBatch({
	path: "docs/rca-template.html",
	name: "rca-template.html",
	comments: [
		{ place: { kind: "selection", quote: "What happened" }, feedback: "Rename to Impact." },
		{ place: { kind: "line", line: 4 }, feedback: "Add the recovery time." },
	],
});

function message(id: string, sequence: number, text: string, origin?: string) {
	return { kind: "message", id, turnId: "turn-1", sequence, revision: 0, role: "user", ...(origin ? { origin } : {}), text, streaming: false, createdAt: now };
}

async function openConversation(page: Page, messages: unknown[], { developerMode }: { developerMode: boolean }) {
	await page.addInitScript((on) => window.localStorage.setItem("ao.developerMode", on ? "true" : "false"), developerMode);
	await installFakeAgent(page, { workers: [{ id: sessionId, title: "Chevron click", mode: "chat" }] });
	await page.route(`**/api/v1/sessions/${sessionId}/**`, async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.endsWith("/conversation")) {
			await route.fulfill({
				json: {
					conversationId: `conversation-${sessionId}`,
					sessionId,
					harness: "codex",
					mode: "chat",
					controller: "ready",
					latestSequence: messages.length,
					oldestSequence: 1,
					hasMoreBefore: false,
					turns: [{ id: "turn-1", state: "completed", requestedAt: now, startedAt: now, completedAt: now }],
					messages,
					activities: [],
					settings: {},
				},
			});
			return;
		}
		if (path.endsWith("/conversation/models")) return route.fulfill({ json: { models: [], selected: {} } });
		if (path.endsWith("/conversation/skills")) return route.fulfill({ json: { skills: [] } });
		if (path.endsWith("/workspace/files")) return route.fulfill({ json: { files: [], truncated: false } });
		if (path.endsWith("/interface-transition")) return route.fulfill({ json: { supported: true, targetMode: "tui" } });
		await route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "not found" } } });
	});
	// Navigation can finish before the lazy chat module requests its fixture.
	// Start layout/interaction assertions only after that conversation is ready.
	await Promise.all([
		page.waitForResponse((response) =>
			new URL(response.url()).pathname === `/api/v1/sessions/${sessionId}/conversation`
			&& response.request().method() === "GET" && response.ok()),
		page.goto(`/#/projects/fake-proj/sessions/${sessionId}`),
	]);
}

/** Clicks the centre of the line's chevron the way a pointer does, so whatever paints on top there gets the click. */
async function clickChevron(page: Page, line: Locator) {
	// The chevron is the last icon drawn on the toggle's own row.
	const chevron = line.locator("button[aria-expanded]").first().locator("xpath=..").locator(":scope > svg").last();
	// Opening a line scrolls the chat along with it for a moment: click once the chevron holds still.
	let box = await chevron.boundingBox();
	await expect.poll(async () => {
		const last = box;
		box = await chevron.boundingBox();
		return last !== null && box !== null && last.x === box.x && last.y === box.y;
	}, { intervals: [100] }).toBe(true);
	if (!box) throw new Error("chevron not rendered");
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function expectChevronToggles(page: Page, line: Locator) {
	const toggle = line.locator("button[aria-expanded]").first();
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
	await clickChevron(page, line);
	await expect(toggle).toHaveAttribute("aria-expanded", "true");
	// The open chevron is turned: this is the click that broke.
	await clickChevron(page, line);
	await expect(toggle).toHaveAttribute("aria-expanded", "false");
}

test("the chevron opens and closes PR, review and artifact comment lines @T0", async ({ page }) => {
	await openConversation(page, [
		message("ci", 1, ciFailing, "automation"),
		message("review", 2, reviewDone, "automation"),
		message("artifact", 3, artifactComments),
	], { developerMode: false });

	await expectChevronToggles(page, page.getByTestId("pull-request-event"));
	await expectChevronToggles(page, page.getByTestId("review-done-event"));
	await expectChevronToggles(page, page.getByTestId("artifact-comments-line"));
});

test("the chevron opens and closes the PR feedback line in Developer Mode @T0", async ({ page }) => {
	await openConversation(page, [message("ci", 1, ciFailing, "automation")], { developerMode: true });

	await expectChevronToggles(page, page.getByTestId("pull-request-feedback"));
});
