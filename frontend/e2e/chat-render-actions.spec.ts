import { expect, test } from "@playwright/test";
import { installFakeAgent } from "./support/fake-bridge";

const sessionId = "chat-render-actions";
const renderPath = `/api/v1/sessions/${sessionId}/renders/sample`;
const title = "Interactive sample";
const now = "2026-08-18T08:05:58Z";

for (const width of [1000, 720]) {
	test(`inline render controls remain clickable at viewport width ${width} @T0`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await installFakeAgent(page, {
			workers: [{ id: sessionId, title, mode: "chat" }],
		});
		await page.route(`**/api/v1/sessions/${sessionId}/conversation{,?*}`, (route) =>
			route.fulfill({
				json: {
					conversationId: "conversation-render-actions",
					sessionId,
					harness: "codex",
					mode: "chat",
					controller: "ready",
					latestSequence: 1,
					oldestSequence: 1,
					hasMoreBefore: false,
					turns: [{ id: "turn-1", state: "completed", requestedAt: now, completedAt: now }],
					messages: [],
					activities: [{
						kind: "activity",
						id: "render-1",
						turnId: "turn-1",
						sequence: 1,
						revision: 0,
						activityKind: "system",
						status: "completed",
						summary: title,
						detail: { event: "render", render: { id: "sample", path: renderPath, title, height: 240 } },
						createdAt: now,
					}],
					settings: {},
				},
			}),
		);
		await page.route(`**${renderPath}`, (route) => route.fulfill({
			contentType: "text/html",
			body: `<!doctype html><html lang="en"><body>
				<div style="position: absolute; top: 4px; right: 4px">
					<button onclick="document.querySelector('output').textContent = 'First selected'">First</button>
					<button onclick="document.querySelector('output').textContent = 'Second selected'">Second</button>
				</div>
				<output>Choose an option</output>
				<div style="margin-top: 450px">End of sample</div>
			</body></html>`,
		}));

		await page.goto(`/#/projects/fake-proj/sessions/${sessionId}`);
		const iframe = page.locator(`iframe[title="${title}"]`);
		const content = iframe.contentFrame();
		const wrap = page.getByRole("button", { name: "Wrap content" });
		const expand = page.getByRole("button", { name: "Expand page" });
		await expect(iframe).toBeVisible();
		await expect(iframe).toHaveCSS("height", "240px");
		expect(await iframe.evaluate((node) => node.clientWidth)).toBe(
			await iframe.evaluate((node) => node.parentElement!.clientWidth),
		);

		const activity = page.locator('[data-chat-activity-id="render-1"]');
		const toolbar = activity.locator(":scope > header");
		const card = activity.locator(":scope > [data-render-frame]");
		await expect(toolbar.getByText(title)).toBeVisible();
		await expect(toolbar.getByRole("button")).toHaveCount(3);
		await expect(card.locator("iframe")).toBeVisible();
		await expect(card.getByRole("button")).toHaveCount(0);
		const toolbarBox = (await toolbar.boundingBox())!;
		expect(toolbarBox.y + toolbarBox.height).toBeLessThan((await card.boundingBox())!.y);

		await expand.hover();
		for (const option of ["First", "Second"]) {
			await content.getByRole("button", { name: option }).click({ timeout: 3000 });
			await expect(content.getByRole("status")).toHaveText(`${option} selected`);
		}

		await content.getByRole("button", { name: "Second" }).hover();
		await page.mouse.wheel(0, 500);
		await expect(content.getByText("End of sample")).toBeInViewport();

		await wrap.click();
		await expect(wrap).toBeFocused();
		await expect(wrap).toHaveAttribute("aria-pressed", "true");
		await page.keyboard.press("Space");
		await expect(wrap).toHaveAttribute("aria-pressed", "false");
		await page.keyboard.press("Tab");
		await expect(page.getByRole("button", { name: "Open in Orchestrator Browser" })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(expand).toBeFocused();
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog", { name: title });
		await expect(dialog).toBeVisible();
		const expandedFrame = dialog.locator("iframe");
		const expandedWrap = dialog.getByRole("button", { name: "Wrap content" });
		await expect(expandedFrame).toBeVisible();
		const wrapBox = (await expandedWrap.boundingBox())!;
		const frameBox = (await expandedFrame.boundingBox())!;
		expect(wrapBox.y + wrapBox.height).toBeLessThan(frameBox.y);
		await expandedWrap.click();
		await expect(expandedWrap).toHaveAttribute("aria-pressed", "true");
		const expandedContent = expandedFrame.contentFrame();
		await expandedContent.getByRole("button", { name: "Second" }).click();
		await expect(expandedContent.getByRole("status")).toHaveText("Second selected");
	});
}
