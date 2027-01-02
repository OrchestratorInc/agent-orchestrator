import { expect, type Page } from "@playwright/test";

/** Opening a session leaves the inspector closed; open it for specs that exercise the rail. */
export async function openInspector(page: Page) {
	await page.getByRole("button", { name: "Open inspector panel" }).click();
	const inspector = page.locator("#inspector");
	await expect(inspector).toBeVisible();
	// The rail never moves while it opens: a clip sweeps across it, so its box
	// is final at once while its left part is still covered. Wait for the sweep
	// to land before pointing at the content.
	await expect(inspector).toHaveAttribute("data-motion", "instant");
	return inspector;
}

export async function openInspectorPanel(page: Page, panel: "browser" | "changes" | "files" | "reviews") {
	await page.getByTestId("inspector-add-tab").click();
	await page.getByTestId(`inspector-launcher-item-${panel}`).click();
}
