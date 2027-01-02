import { expect, test, type Page } from "@playwright/test";
import { openInspector, openInspectorPanel } from "./support/open-inspector";

async function expectAddressBelowInspectorTabs(page: Page) {
	await expect
		.poll(async () => {
			const tabs = await page.locator("#inspector .session-inspector__tablist").boundingBox();
			const address = await page.getByTestId("browser-address-bar").boundingBox();
			if (!tabs || !address) return false;
			return address.y >= tabs.y + tabs.height;
		})
		.toBe(true);
}

test("@P0 browser address stays below the inspector tabs across window widths", async ({ page }) => {
	await page.goto("/#/projects/ao-demo/sessions/demo-working");
	await openInspector(page);
	await openInspectorPanel(page, "browser");
	for (const width of [1440, 1100, 960]) {
		await page.setViewportSize({ width, height: 720 });
		await expect(page.getByTestId("browser-address-bar")).toBeVisible();
		await expectAddressBelowInspectorTabs(page);
	}
});
