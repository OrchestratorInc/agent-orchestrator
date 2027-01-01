import { expect, test } from "@playwright/test";
import { installFakeAgent, installFakeBridge } from "./support/fake-bridge";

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
		await expect(page.getByRole("button", { name: /open in .*browser/i })).toHaveCount(0);
		await expect(expand).toBeFocused();
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog", { name: title });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("button", { name: /browser/i })).toHaveCount(0);
		await expect(dialog.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts allow-forms");
	});
}

test("Cloud chat renders run in the sandbox without browser or link requests @T0", async ({ page, baseURL }) => {
	await installFakeBridge(page);
	const unexpected: string[] = [];
	page.on("popup", () => unexpected.push("popup"));
	await page.context().route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin === baseURL && !url.pathname.startsWith("/api/")) return route.continue();
		unexpected.push(url.pathname);
		return route.abort();
	});
	await page.goto("/e2e/chat-render/harness.html");
	const inline = page.frameLocator("iframe");
	await expect(inline.locator("body")).toHaveAttribute("data-origin", "null");
	await expect(inline.locator("body")).toHaveAttribute("data-parent", "blocked");
	await expect(inline.locator("body")).toHaveAttribute("data-storage", "blocked");
	expect(await inline.locator("body").evaluate(() => document.referrer)).toBe("");
	await inline.getByRole("button", { name: "Select" }).click();
	await expect(page.getByRole("button", { name: /browser/i })).toHaveCount(0);
	await page.getByRole("button", { name: "Expand page" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.frameLocator("iframe").locator("body")).toHaveAttribute("data-origin", "null");
	await expect(dialog.getByRole("button", { name: /browser/i })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(inline.getByRole("button", { name: "Selected" })).toBeVisible();
	expect(await page.evaluate(() => (window as unknown as { renderCalls: string[] }).renderCalls)).toEqual([
		"GET /api/cloud/v1/orgs/org/sessions/chat/renders/sample reader",
	]);
	expect(page.context().pages()).toHaveLength(1);
	expect(unexpected).toEqual([]);
});
