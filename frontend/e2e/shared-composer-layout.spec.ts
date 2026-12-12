import { expect, test } from "@playwright/test";

for (const width of [960, 390]) {
 test(`expanded queue stays above the shared draft at ${width}px @T0`, async ({ page }) => {
	await page.setViewportSize({ width, height: 760 });
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/e2e/shared-composer/harness.html");
	const queue = page.getByTestId("queued-message-dock");
	await expect(queue).toHaveAttribute("data-expanded", "true");
	const notice = page.locator("[data-shared-composer-notice]");
	const form = page.locator("form.cursor-chat-composer");
	const draft = page.getByRole("region", { name: "Alice Example's draft" });
	await expect(draft).toContainText("Keep this live draft fully visible");
	const [q, n, d, f] = await Promise.all([queue.boundingBox(), notice.boundingBox(), draft.boundingBox(), form.boundingBox()]);
	expect(q && n && d && f).toBeTruthy();
	expect(q!.y + q!.height).toBeLessThanOrEqual(n!.y + 1);
	expect(n!.y + n!.height).toBeLessThanOrEqual(f!.y + 1);
	expect(d!.y).toBeGreaterThanOrEqual(n!.y);
	expect(d!.y + d!.height).toBeLessThanOrEqual(n!.y + n!.height + 1);
	await expect(page.getByLabel("Message the agent")).toHaveAttribute("contenteditable", "false");
	await expect(page.getByLabel("Message the agent")).toHaveAttribute("aria-description", "");
	expect(await form.evaluate(el => getComputedStyle(el).borderTopLeftRadius)).toBe("0px");
	await page.getByRole("button", { name: "Request turn" }).click();
	await expect(notice.getByRole("status")).toContainText("You're number 1 in line");
	await page.getByRole("button", { name: "Leave line" }).click();
	await expect(page.getByRole("button", { name: "Request turn" })).toBeVisible();
	await page.getByRole("button", { name: "Show only me" }).click();
	await expect(notice).toHaveCount(0);
	await expect(page.getByLabel("Message the agent")).toHaveAttribute("contenteditable", "true");
	expect(await form.evaluate(el => Number.parseFloat(getComputedStyle(el).borderTopLeftRadius))).toBeGreaterThan(0);
 });
}

test("open queue keeps a solid fill over a translucent window @T0", async ({ page }) => {
	await page.goto("/e2e/shared-composer/harness.html");
	const queue = page.getByTestId("queued-message-dock");
	await expect(queue).toHaveAttribute("data-expanded", "true");
	await page.evaluate(() => document.documentElement.setAttribute("data-window-translucent", "true"));
	// The open queue floats over the transcript's last rows; a see-through fill lets them show through it.
	const alpha = await queue.evaluate(el => {
		const color = getComputedStyle(el).backgroundColor;
		const match = color.match(/\/\s*([\d.]+)(%?)\s*\)$/) ?? color.match(/^rgba\(.*,\s*([\d.]+)()\s*\)$/);
		return match ? Number.parseFloat(match[1]) / (match[2] ? 100 : 1) : color === "transparent" ? 0 : 1;
	});
	expect(alpha).toBe(1);
});

test("composer and the queue on it share one opaque fill on a see-through dark window @T0", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/e2e/shared-composer/harness.html");
	await page.getByRole("button", { name: "Show only me" }).click();
	await expect(page.locator("[data-shared-composer-notice]")).toHaveCount(0);
	const queue = page.getByTestId("queued-message-dock");
	const form = page.locator("form.cursor-chat-composer");
	// Interface v2 on a see-through window with Vercel's black sidebar, where mixing
	// the composer's tint into --sidebar in OKLCH stayed black beside the gray composer.
	// The stack floats over the transcript as it does in a session (docked placement).
	await page.evaluate(() => {
		const root = document.documentElement;
		root.setAttribute("data-new-desktop-ui", "");
		root.setAttribute("data-window-translucent", "true");
		root.setAttribute("data-style-theme", "vercel");
		root.style.setProperty("--background", "#0a0a0a");
		root.style.setProperty("--sidebar", "#000000");
		root.style.setProperty("--foreground", "#ededed");
		document.querySelector("main")!.setAttribute("data-composer-placement", "dock");
	});
	const fill = (el: Element) => getComputedStyle(el).backgroundColor;
	const formFill = await form.evaluate(fill);
	// Opaque: no alpha part, so the transcript cannot show through the strip.
	expect(formFill).not.toMatch(/\/|rgba|transparent/);
	// The dock, its header and its body each paint a fill; all of them match the composer.
	for (const part of [queue, queue.locator(".queue-dock-toggle"), queue.locator(".queue-dock-body")]) {
		expect(await part.evaluate(fill)).toBe(formFill);
	}
	// The composer paints above the queue card, so its 8% outline divides the two.
	const card = page.getByTestId("queued-composer-dock");
	expect(Number(await form.evaluate(el => getComputedStyle(el).zIndex))).toBeGreaterThan(Number(await card.evaluate(el => getComputedStyle(el).zIndex)));
	expect(await form.evaluate(el => getComputedStyle(el).boxShadow)).toMatch(/\/ 0\.08\)/);
	// The queue ends 1px above the composer, where that outline starts.
	const [q, f] = await Promise.all([queue.boundingBox(), form.boundingBox()]);
	expect(f!.y - (q!.y + q!.height)).toBeCloseTo(1, 1);
});
