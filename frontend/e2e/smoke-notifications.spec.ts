import { expect, test } from "@playwright/test";
import { installFakeAgent } from "./support/fake-bridge";
import { installFakeTerminalMux } from "./support/fake-terminal-mux";

// NTF-003 RENDERER SMOKE (issue #2483, renderer slice). dev:web + fake bridge —
// not the canonical T0/P0 gate. The real transport boundary is exercised only in
// the packaged-app pod gate (#2697), which today runs a boot-level smoke (app
// launches, daemon ready), NOT this case — per-case pod coverage is future work.
// The notification bell (NotificationCenter) is
// platform-gated to Linux, so we override navigator.platform. The daemon's
// unread list is REST-routed; a needs-input notification then arrives over the
// fake notifications SSE stream (the session-driven part) and the unread badge
// count must track both — exactly the real transport's fetch + merge path.

// #2483 NTF-003.
test("renderer: notification center shows the correct unread count @T0 @NTF", async ({ page }) => {
	await installFakeAgent(page, { platform: "Linux x86_64" });

	// The daemon's initial unread list (two, one of them a needs-input alert).
	await page.route(/\/api\/v1\/notifications\?/, (route) =>
		route.fulfill({
			json: {
				notifications: [
					{
						id: "n1",
						type: "needs_input",
						title: "Worker needs your input",
						body: "",
						status: "unread",
						sessionId: "fake-a",
						projectId: "fake-proj",
						target: { kind: "session", sessionId: "fake-a" },
						createdAt: new Date().toISOString(),
					},
					{
						id: "n2",
						type: "ready_to_merge",
						title: "PR ready to merge",
						body: "",
						status: "unread",
						sessionId: "fake-b",
						projectId: "fake-proj",
						target: { kind: "session", sessionId: "fake-b" },
						createdAt: new Date().toISOString(),
					},
				],
			},
		}),
	);

	await page.goto("/#/projects/ao-demo");
	// The global board on Linux renders the bell in its subhead actions.
	const bell = page.getByRole("button", { name: "2 unread notifications" });
	await expect(bell).toBeVisible();

	// A session-driven needs-input notification arrives over SSE (no refetch); the
	// count climbs to 3 through the transport's merge path.
	await page.evaluate(() =>
		window.__aoFakeAgent!.notify({
			id: "n3",
			type: "needs_input",
			title: "Second worker needs input",
			sessionId: "fake-c",
		}),
	);
	await expect(page.getByRole("button", { name: "3 unread notifications" })).toBeVisible();
});

test("opening a needs-input notification reveals the approval behind a shell tab @T0 @NTF", async ({ page }) => {
	const sessionId = "release";
	const projectId = "demo";
	const createdAt = new Date().toISOString();
	await installFakeAgent(page, {
		projectId, projectName: "Demo", platform: "Linux x86_64", expandProject: true,
		workers: [
			{ id: sessionId, title: "Publish the branch", provider: "claude-code", mode: "chat" },
			{ id: "docs", title: "Update the docs", mode: "chat" },
		],
	});
	await installFakeTerminalMux(page, { "shellterm-preview-1": "demo $ " });
	const notification = {
		id: "push", type: "needs_input", title: "Publish the branch needs your input", sessionId, projectId,
		body: "", status: "unread", target: { kind: "session", sessionId }, createdAt,
	};
	let waiting = false;
	await page.route("http://127.0.0.1:8080/api/v1/**", async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.endsWith("/conversation")) {
			const worker = path.split("/").at(-2);
			const pending = waiting && worker === sessionId;
			await route.fulfill({ json: {
				sessionId: worker, conversationId: worker, harness: "claude-code",
				controller: "busy", mode: "chat", oldestSequence: 1, latestSequence: pending ? 2 : 1,
				turns: [{ id: "turn", state: "running", requestedAt: createdAt, startedAt: createdAt }],
				messages: [{ kind: "message", id: "prompt", turnId: "turn", role: "user", origin: "human",
					text: worker === sessionId ? "Publish the branch." : "Update the docs.", sequence: 1, revision: 1, createdAt }],
				activities: pending ? [{
					kind: "activity", id: "approval", requestId: "push", turnId: "turn", sequence: 2, revision: 1,
					activityKind: "approval", status: "pending", summary: "git push", createdAt,
					detail: { input: { command: "git push" }, decisions: [
						{ id: "reject_once", kind: "reject_once", label: "Deny" },
						{ id: "allow_once", kind: "allow_once", label: "Allow once" },
					] },
				}] : [],
			} });
		} else {
			await route.fulfill({
				json: { status: "ok", notifications: waiting ? [notification] : [], models: [], skills: [], agents: [], files: [] },
			});
		}
	});

	await page.goto(`/#/projects/${projectId}/sessions/${sessionId}`);
	await page.locator("#terminal").getByRole("button", { name: "New tab" }).click();
	await page.getByRole("menuitem", { name: "New terminal" }).click();
	await expect(page.getByTestId("chat-shell-terminal")).toBeVisible();
	await page.getByRole("button", { name: "Open Update the docs" }).click();
	await expect(page).toHaveURL(/sessions\/docs$/);
	await expect(page.getByRole("combobox", { name: "Message the agent" })).toBeFocused();

	waiting = true;
	await page.evaluate((item) => {
		window.__aoFakeAgent!.setStatus(item.sessionId, "needs_input", "waiting_input");
		window.__aoFakeAgent!.emitConversationEvent(item.sessionId, item.sessionId);
		window.__aoFakeAgent!.notify(item);
	}, notification);
	await page.getByRole("button", { name: /unread notification/ }).click();
	await page.getByRole("dialog", { name: "Notifications" }).getByText(notification.title).click();
	await expect(page).toHaveURL(/sessions\/release$/);
	await expect(page.getByRole("button", { name: /^Deny/ })).toBeVisible();
	await expect(page.getByRole("button", { name: "Allow once" })).toBeVisible();
	await page.getByRole("tab", { name: "Terminal 1" }).click();
	await expect(page.getByTestId("chat-shell-terminal")).toBeVisible();

	await page.getByRole("button", { name: "Open Update the docs" }).click();
	await expect(page.getByRole("combobox", { name: "Message the agent" })).toBeFocused();
	await page.goBack();
	await expect(page).toHaveURL(/sessions\/release$/);
	await expect(page.getByTestId("chat-shell-terminal")).toBeVisible();
});
