import { expect, test } from "@playwright/test";
import { installFakeAgent, installFakeBridge } from "./support/fake-bridge";

// Repro for the titlebar history arrows: navigate home → project → back,
// then the forward arrow must be enabled and actually traverse forward.
test("titlebar back/forward arrows traverse history", async ({ page }) => {
	await page.goto("/");
	await expect(page.getByText("Projects", { exact: true })).toBeVisible();

	// Navigate: home → session view (in-app push).
	await page.getByRole("button", { name: "Open refactor-mux" }).click();
	await expect(page).toHaveURL(/sessions\/refactor-mux/);

	const back = page.getByRole("button", { name: "Go back" });
	const forward = page.getByRole("button", { name: "Go forward" });

	await expect(forward).toBeDisabled();
	await expect(back).toBeEnabled();

	await back.click();
	await expect(page).not.toHaveURL(/sessions\/refactor-mux/);

	await expect(forward).toBeEnabled();
	await forward.click();
	await expect(page).toHaveURL(/sessions\/refactor-mux/);
});

test("@P0 a relaunch reopens the page that was open, with Back and Forward, and skips a session that is gone", async ({ context }) => {
	test.setTimeout(60_000);
	const launch = async (workerIds: string[]) => {
		const page = await context.newPage();
		await installFakeBridge(page);
		await installFakeAgent(page, {
			projectId: "shop",
			projectName: "shop",
			workers: workerIds.map((id) => ({ id, title: `Task ${id}` })),
		});
		await page.addInitScript(() => {
			Object.assign(window.ao!, {
				recentPlaces: {
					read: () => JSON.parse(localStorage.getItem("test.places") ?? "null"),
					save: (places: unknown) => localStorage.setItem("test.places", JSON.stringify(places)),
				},
			});
		});
		await page.goto("/");
		return page;
	};

	const first = await launch(["one", "two", "three"]);
	await first.getByRole("button", { name: "Toggle shop sessions" }).click();
	for (const id of ["one", "two", "three"]) await first.getByRole("button", { name: `Open Task ${id}` }).click();
	await expect(first).toHaveURL(/sessions\/three$/);
	await first.getByRole("button", { name: "Collapse sidebar" }).first().click();
	await first.getByRole("button", { name: "Go back" }).click();
	await expect(first).toHaveURL(/sessions\/two$/);
	await first.close();

	const second = await launch(["one", "two", "three"]);
	await expect(second).toHaveURL(/sessions\/two$/);
	await second.getByRole("button", { name: "Go forward" }).click();
	await expect(second).toHaveURL(/sessions\/three$/);
	await second.close();

	const third = await launch(["one"]);
	await expect(third).toHaveURL(/sessions\/one$/, { timeout: 15_000 });
	await expect(third.getByTestId("session-missing")).toHaveCount(0);
});
