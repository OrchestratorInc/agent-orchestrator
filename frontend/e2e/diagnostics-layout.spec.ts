import { expect, test, type Page } from "@playwright/test";
import { installFakeAgent } from "./support/fake-bridge";

// Playwright hides scrollbars by default, which hides the shift this guards against.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const processes = Array.from({ length: 12 }, (_, index) => ({
	pid: 100 + index,
	ppid: index === 0 ? 1 : 100,
	rssBytes: 40_000_000,
	cpuPercent: 0,
	command: `tool-${index}`,
}));
const sampledAt = "2026-12-26T00:00:00Z";
const reading = (sessionId: string) => ({ sessionId, rssBytes: 480_000_000, processCount: processes.length, cpuPercent: 0, sampledAt, processes });

async function measure(page: Page, clicked: string) {
	return page.getByTestId("session-memory-table").evaluate((table, clicked) => {
		const box = (element: Element) => {
			const { left, top, width } = element.getBoundingClientRect();
			return { left, top, width };
		};
		const find = (id: string) => document.querySelector(`[data-testid="${id}"]`)!;
		return {
			machine: box(find("session-memory-stacked")),
			cpu: box(find("session-cpu-graph")),
			columns: [...table.querySelectorAll("th")].map(box),
			clicked: box(find(clicked)),
		};
	}, clicked);
}

test("@P0 expanding a Diagnostics row past the window height moves nothing above it", async ({ page }) => {
	await installFakeAgent(page, {
		projectId: "diagnostics",
		projectName: "Diagnostics",
		workers: [{ id: "worker", provider: "claude-code", title: "Worker", mode: "chat", status: "idle", activity: "idle" }],
	});
	await page.addInitScript(() => {
		localStorage.setItem("ao.developerMode", "true");
		localStorage.setItem("ao.diagnostics", "true");
	});
	await page.route("**/api/v1/usage/sessions/memory*", (route) =>
		route.fulfill({
			headers: { "access-control-allow-origin": "*" },
			json: {
				sessions: [reading("worker")],
				system: { totalBytes: 32e9, availableBytes: 8e9, swapTotalBytes: 0, swapUsedBytes: 0, swapBytesPerSec: 0, cpuCount: 10, load1: 2, cpuPercent: 10, cpuMeasured: true, pressureRaw: 1, pressureSource: "memorystatus" },
				app: { rssBytes: 960_000_000, processCount: 24, cpuPercent: 0, cpuMeasured: true, own: reading("") },
			},
		}),
	);
	await page.setViewportSize({ width: 1440, height: 740 });
	await page.goto("/#/settings");
	await page.getByRole("button", { name: "Diagnostics", exact: true }).click();

	const scroller = page.locator(".settings-thin-scrollbar", { has: page.getByTestId("memory-diagnostics") });
	const overflows = () => scroller.evaluate((element) => element.scrollHeight > element.clientHeight);
	for (const testId of ["session-memory-own-row", "session-memory-row"]) {
		const row = page.getByTestId(testId);
		await expect(row).toBeVisible();
		expect(await overflows()).toBe(false);
		const collapsed = await measure(page, testId);

		await row.click();
		await expect(row).toHaveAttribute("aria-expanded", "true");
		expect(await overflows()).toBe(true);
		expect(await measure(page, testId)).toEqual(collapsed);

		await row.click();
		await expect(row).toHaveAttribute("aria-expanded", "false");
		expect(await measure(page, testId)).toEqual(collapsed);
	}
});
