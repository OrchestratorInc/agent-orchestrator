import { expect, test, type Locator } from "@playwright/test";
import { installFakeBridge } from "./support/fake-bridge";

async function expectFullLabel(label: Locator, name: string) {
	await expect(label).toBeVisible();
	await expect(label).toHaveText(name);
	const clippedLines = await label.evaluate(async (element) => {
		await document.fonts.ready;
		const range = document.createRange();
		range.selectNodeContents(element);
		const bounds = element.getBoundingClientRect();
		return [...range.getClientRects()]
			.filter((line) => line.right > bounds.right + 1 || line.bottom > bounds.bottom + 1)
			.map((line) => ({ textWidth: line.width, labelWidth: bounds.width, bottomOverflow: line.bottom - bounds.bottom }));
	});
	expect.soft(clippedLines, `Clipped lines in "${name}"`).toEqual([]);
}

test("long microphone names are readable in Dictation settings @T0", async ({ page }) => {
	const prefix = "Acme Professional Conference Audio Interface USB Microphone Array (Digital Audio Input)";
	const labels = [`${prefix} - Desk`, `${prefix} - Studio`];
	await page.setViewportSize({ width: 900, height: 760 });
	await installFakeBridge(page, { daemonPort: Number(process.env.AO_E2E_PORT ?? 5173) });
	await page.route("**/api/v1/dictation", (route) => route.fulfill({ json: { models: [], language: "" } }));
	await page.addInitScript((names) => {
		navigator.mediaDevices.enumerateDevices = async () =>
			names.map((label, index) => ({ deviceId: `microphone-${index}`, kind: "audioinput", groupId: "", label, toJSON: () => ({}) }));
	}, labels);

	await page.goto("/#/settings");
	await page.getByRole("button", { name: "Dictation", exact: true }).click();
	const microphone = page.getByRole("combobox", { name: "Microphone" });
	await microphone.press("Enter");
	for (const label of labels) {
		await expectFullLabel(page.getByRole("option", { name: label }).locator(":scope > span"), label);
	}
	await page.keyboard.press("End");
	await expect(page.getByRole("option", { name: labels[1] })).toBeFocused();
	await page.keyboard.press("Enter");
	await expectFullLabel(microphone.locator('[data-slot="select-value"]'), labels[1]);
});

test("advanced models have their own page in Dictation settings @T0", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 860 });
	await installFakeBridge(page, { daemonPort: Number(process.env.AO_E2E_PORT ?? 5173) });
	const model = (id: string, name: string, installed: boolean) => ({ id, name, installed, available: true, downloadBytes: 270_000_000, languages: ["en"] });
	await page.route("**/api/v1/dictation", (route) =>
		route.fulfill({
			json: {
				selected: "phonon-2.5-en",
				language: "",
				models: [model("handy-computer/whisper-small-gguf", "Whisper Small", false), model("phonon-2.5-en", "Phonon 2.5 English", true)],
			},
		}),
	);

	await page.goto("/#/settings");
	await page.getByRole("button", { name: "Dictation", exact: true }).click();
	await page.getByRole("button", { name: "Advanced models: Phonon 2.5 English" }).click();
	await expect(page.getByRole("heading", { name: "Advanced models" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Download", exact: true })).toBeVisible();
	await expect(page.getByRole("combobox", { name: "Microphone" })).toHaveCount(0);
	await page.locator('[data-section="dictation"]').locator("xpath=..").getByRole("button", { name: "Dictation", exact: true }).click();
	await expect(page.getByRole("combobox", { name: "Microphone" })).toBeVisible();
});
