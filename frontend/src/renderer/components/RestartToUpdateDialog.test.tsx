import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { RestartToUpdateDialog } from "./RestartToUpdateDialog";
import { AppBrowserLinkContext } from "./AppLink";
import { useUiStore } from "../stores/ui-store";
import { TooltipProvider } from "./ui/tooltip";
import type { UpdateStatus } from "../../main/update-settings";
import { appI18n } from "../i18n";

const { updInstall, updRelaunch, updGetStatus, updOnStatus, openExternal, useWorkspaceQueryMock, workspaceData } = vi.hoisted(() => ({
	updInstall: vi.fn(),
	openExternal: vi.fn(),
	updRelaunch: vi.fn(),
	updGetStatus: vi.fn(),
	updOnStatus: vi.fn(),
	useWorkspaceQueryMock: vi.fn(),
	workspaceData: { current: [] as unknown[] },
}));

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		app: { openExternal },
		updates: { getStatus: updGetStatus, install: updInstall, relaunch: updRelaunch, onStatus: updOnStatus },
	},
}));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: (options?: unknown) => useWorkspaceQueryMock(options),
}));

function session(overrides: Record<string, unknown> = {}) {
	return {
		id: "s1",
		title: "Fix the updater",
		workspaceName: "agent-orchestrator",
		provider: "claude-code",
		mode: "chat",
		status: "working",
		...overrides,
	};
}

function renderDialog(status: UpdateStatus) {
	updGetStatus.mockResolvedValue(status);
	return render(
		<TooltipProvider>
			<RestartToUpdateDialog />
		</TooltipProvider>,
	);
}

beforeEach(() => {
	for (const m of [updInstall, updRelaunch, updGetStatus, updOnStatus, openExternal, useWorkspaceQueryMock]) m.mockReset();
	openExternal.mockResolvedValue(undefined);
	updOnStatus.mockReturnValue(() => undefined);
	useWorkspaceQueryMock.mockImplementation(() => ({ data: workspaceData.current }));
	workspaceData.current = [];
	useUiStore.setState({ updateInstallPromptOpen: false });
});

it("renders nothing at all while closed", () => {
	renderDialog({ state: "downloaded" });
	expect(screen.queryByTestId("restart-to-update-dialog")).toBeNull();
	// Gated before the hooks run, so the status channel is never subscribed.
	expect(updGetStatus).not.toHaveBeenCalled();
	expect(updOnStatus).not.toHaveBeenCalled();
});

it("shows what the build changes", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({
		state: "downloaded",
		version: "0.12.11-nightly.202609021713",
		releaseNotes: "Fixed the re-stage loop\nRebuilt the Updates page",
	});
	expect(await screen.findByText(/Fixed the re-stage loop/)).toBeVisible();
	const expected = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(
		new Date(Date.UTC(2026, 8, 2, 17, 13)),
	);
	expect(screen.getByText(`Nightly 0.12.11 · ${expected} is ready. It also installs when you quit.`)).toBeVisible();
	expect(screen.queryByText(/Leave Orchestrator closed until it reopens/)).toBeNull();
});

it("shows stable notes without contributor handles and retains linked PR numbers", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({
		state: "downloaded",
		version: "0.13.1",
		releaseNotes: [
			"### Added",
			"",
			"- Add useful workflows by @person in [#123](https://github.com/Untrivial-ai/agent-orchestrator/pull/123)",
			"",
			"**Full Changelog**: https://github.com/Untrivial-ai/agent-orchestrator/compare/v0.13.0...v0.13.1",
		].join("\n"),
	});

	expect(await screen.findByText(/Add useful workflows/)).toBeVisible();
	expect(screen.queryByText(/@person|v0\.13\.0\.\.\.v0\.13\.1|View changelog/)).toBeNull();
	expect(screen.getByRole("link", { name: "#123" })).toHaveAttribute(
		"href",
		"https://github.com/Untrivial-ai/agent-orchestrator/pull/123",
	);
});

it("renders complete nightly changes without contributor handles or formatting syntax", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	const commitUrl = "https://github.com/Untrivial-ai/agent-orchestrator/commit/5994692db97410cb36e8c6725fc7789905d04dae";
	renderDialog({
		state: "downloaded",
		version: "0.13.2-nightly.202609271025",
		releaseNotes: [
			"**Changes in this nightly**",
			"",
			"- Add durable scheduled automations by @Vaibhaav-Tiwari in [#4459](https://github.com/Untrivial-ai/agent-orchestrator/pull/4459)",
			"- Remove Last updated line from model picker by @nikhilachale in [#5930](https://github.com/Untrivial-ai/agent-orchestrator/pull/5930)",
			"- Pass terminal theme hints to every agent by @AgentWrapper in [#5934](https://github.com/Untrivial-ai/agent-orchestrator/pull/5934)",
			"- Revert: simplify pull request summary cards (#4383) by @AgentWrapper in [#5943](https://github.com/Untrivial-ai/agent-orchestrator/pull/5943)",
			"",
			"**Build details**",
			"",
			`- Commit: [5994692](${commitUrl})`,
			"- Built: `2026-09-27 10:25 UTC`",
			"",
			"> Nightly builds contain the newest changes for testing and may be unstable.",
		].join("\n"),
	});

	expect(await screen.findByText("Changes in this nightly")).toBeVisible();
	expect(screen.getByText("Changes in this nightly").closest("strong")).not.toBeNull();
	expect(screen.getByText("Build details").closest("strong")).not.toBeNull();
	expect(screen.getByText("2026-09-27 10:25 UTC").closest("code")).not.toBeNull();
	expect(screen.getByRole("link", { name: "#4459" })).toHaveAttribute(
		"href",
		"https://github.com/Untrivial-ai/agent-orchestrator/pull/4459",
	);
	expect(screen.getByRole("link", { name: "#5943" })).toHaveAttribute(
		"href",
		"https://github.com/Untrivial-ai/agent-orchestrator/pull/5943",
	);
	expect(screen.getByRole("link", { name: "5994692" })).toHaveAttribute("href", commitUrl);
	expect(screen.getByText(/may be unstable/).closest("blockquote")).not.toBeNull();
	expect(screen.queryByText(/@Vaibhaav-Tiwari|@nikhilachale|@AgentWrapper/)).toBeNull();
	expect(screen.queryByText(/\*\*Changes in this nightly\*\*|\[5994692\]|^>/)).toBeNull();
});

it("renders unrelated release-note links as plain text", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({
		state: "downloaded",
		version: "0.13.2-nightly.202609271025",
		releaseNotes: "See [external notes](https://example.com/release) before updating.",
	});

	expect(await screen.findByText((_, element) => (
		element?.tagName === "P" && element.textContent === "See external notes before updating."
	))).toBeVisible();
	expect(screen.queryByRole("link", { name: "external notes" })).toBeNull();
});

it("links the generated nightly comparison without allowing arbitrary compare URLs", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	const comparisonUrl = "https://github.com/OrchestratorInc/agent-orchestrator/compare/v0.13.1...v0.13.2-nightly.202609271025";
	renderDialog({
		state: "downloaded",
		version: "0.13.2-nightly.202609271025",
		releaseNotes: [
			`- 2 more linked changes are included in the [full comparison](${comparisonUrl}).`,
			"- Do not trust [another comparison](https://github.com/another/repo/compare/v1.0.0...v1.1.0).",
		].join("\n"),
	});

	expect(await screen.findByRole("link", { name: "full comparison" })).toHaveAttribute("href", comparisonUrl);
	expect(screen.queryByRole("link", { name: "another comparison" })).toBeNull();
});

it("opens release-note links in the system browser, never the Orchestrator Browser", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	const comparisonUrl = "https://github.com/Untrivial-ai/agent-orchestrator/compare/v0.14.10...v0.14.11-nightly.202611120300";
	const commitUrl = "https://github.com/Untrivial-ai/agent-orchestrator/commit/4d7c9cf";
	const openInAo = vi.fn();
	updGetStatus.mockResolvedValue({
		state: "downloaded",
		version: "0.14.11-nightly.202611120300",
		releaseNotes: [
			"**Changes in this nightly**",
			"",
			`- 2 more linked changes are included in the [full comparison](${comparisonUrl}).`,
			"",
			"**Build details**",
			"",
			`- Commit: [4d7c9cf](${commitUrl})`,
		].join("\n"),
	});
	render(
		<TooltipProvider>
			<AppBrowserLinkContext.Provider value={openInAo}>
				<RestartToUpdateDialog />
			</AppBrowserLinkContext.Provider>
		</TooltipProvider>,
	);

	const comparison = await screen.findByRole("link", { name: "full comparison" });
	expect(fireEvent.click(comparison)).toBe(false);
	expect(fireEvent.click(screen.getByRole("link", { name: "4d7c9cf" }), { metaKey: true })).toBe(false);
	const middle = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
	fireEvent(comparison, middle);
	expect(middle.defaultPrevented).toBe(true);

	expect(openExternal.mock.calls).toEqual([[comparisonUrl], [commitUrl], [comparisonUrl]]);
	expect(openInAo).not.toHaveBeenCalled();
});

it("renders the nightly build date from the UTC instant", async () => {
	// The stamp 202609070300 encodes 03:00 UTC. Near the UTC day boundary the
	// date-only dialog label must show the device-local calendar day of the
	// correct instant, not the stamp digits re-read as local wall time
	// (issue #5059). The expected label is derived from the absolute instant,
	// so this holds in every timezone.
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "0.12.11-nightly.202609070300" });
	const expected = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(
		new Date(Date.UTC(2026, 8, 7, 3, 0)),
	);
	expect(await screen.findByText(`Nightly 0.12.11 · ${expected} is ready. It also installs when you quit.`)).toBeVisible();
});

it("names the sessions that would lose a turn and waits for confirmation", async () => {
	workspaceData.current = [
		{ sessions: [session(), session({ id: "s2", mode: "tui", title: "Terminal one" })] },
	];
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3" });

	const warning = await screen.findByTestId("restart-sessions-warning");
	expect(warning).toHaveTextContent("1 chat will stop mid-turn");
	expect(warning).toHaveTextContent("agent-orchestrator · Fix the updater");
	// The TUI session survives a quit, so naming it would be crying wolf.
	expect(warning).not.toHaveTextContent("Terminal one");

	expect(updInstall).not.toHaveBeenCalled();
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	expect(updInstall).toHaveBeenCalledTimes(1);
});

it("stays quiet when nothing is at risk", async () => {
	workspaceData.current = [
		{
			sessions: [
				session({ mode: "tui" }),
				session({ id: "s2", provider: "codex", chatProviderPreserved: true }),
				session({ id: "s3", provider: "claude-code", chatProviderPreserved: true }),
				session({ id: "s4", provider: "cursor", chatProviderPreserved: true }),
				session({ id: "s5", cloud: { orgId: "org-1" } }),
				session({ id: "s6", hostId: "remote-host-1" }),
			],
		},
	];
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3" });
	await screen.findByTestId("restart-to-update-dialog");
	expect(useWorkspaceQueryMock).toHaveBeenCalledWith({ includeCloud: false });
	expect(screen.queryByTestId("restart-sessions-warning")).toBeNull();
});

it.each([false, undefined])(
	"warns about Codex when persistent ownership is %s",
	async (chatProviderPreserved) => {
		workspaceData.current = [{ sessions: [session({ provider: "codex", chatProviderPreserved })] }];
		useUiStore.setState({ updateInstallPromptOpen: true });
		renderDialog({ state: "downloaded", version: "1.2.3" });

		const warning = await screen.findByTestId("restart-sessions-warning");
		expect(warning).toHaveTextContent("1 chat will stop mid-turn");
		expect(warning).toHaveTextContent("agent-orchestrator · Fix the updater");
		expect(updInstall).not.toHaveBeenCalled();
	},
);

it("cancelling never installs", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3" });
	await screen.findByTestId("restart-to-update-dialog");
	await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(updInstall).not.toHaveBeenCalled();
	expect(useUiStore.getState().updateInstallPromptOpen).toBe(false);
});

function deferredInstall() {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
	updInstall.mockReturnValue(promise);
	return { resolve, reject };
}

it("keeps notes and session risks visible, blocks duplicate submits and dismissal, shows a minimal preparing state, and closes on success", async () => {
	const install = deferredInstall();
	workspaceData.current = [{ sessions: [session()] }];
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3", releaseNotes: "Safer updates" });
	await screen.findByText("Safer updates");
	const confirm = screen.getByRole("button", { name: "Restart" });
	act(() => { fireEvent.click(confirm); fireEvent.click(confirm); });
	expect(updInstall).toHaveBeenCalledTimes(1);
	// Minimal working state: the button relabels and disables; no progress bar.
	expect(confirm).toBeDisabled();
	expect(confirm).toHaveTextContent(/^Preparing$/);
	expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
	expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
	expect(screen.queryByRole("progressbar")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	await userEvent.keyboard("{Escape}");
	const overlay = document.querySelector('[data-slot="dialog-overlay"]')!;
	fireEvent.pointerDown(overlay);
	fireEvent.click(overlay);
	expect(useUiStore.getState().updateInstallPromptOpen).toBe(true);
	expect(screen.getByTestId("restart-sessions-warning")).toBeVisible();
	// Notes and version stay visible through a status change, still no progress bar.
	act(() => updOnStatus.mock.calls[0][0]({ state: "downloading", percent: 42.5 }));
	expect(screen.queryByRole("progressbar")).toBeNull();
	expect(screen.getByText("Safer updates")).toBeVisible();
	expect(screen.getByText("v1.2.3 is ready. It also installs when you quit.")).toBeVisible();
	await act(async () => install.resolve());
	expect(screen.queryByTestId("restart-to-update-dialog")).toBeNull();
});

it("shows an inline failure and retries by relaunching AO", async () => {
	const install = deferredInstall();
	updRelaunch.mockResolvedValue(undefined);
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3", releaseNotes: "Safer updates" });
	await screen.findByText("Safer updates");
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	await act(async () => install.reject(new Error("Error invoking remote method 'updates:install': Error: Couldn't finish preparing the update. Retry to try again.")));
	expect(screen.getByRole("alert")).toHaveTextContent("Couldn't prepare the update. Try again.");
	expect(screen.getByRole("alert")).toHaveTextContent("Couldn't finish preparing the update. Retry to try again.");
	expect(screen.getByRole("alert")).not.toHaveTextContent("Error invoking remote method");
	expect(screen.getByText("Safer updates")).toBeVisible();
	expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
	expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
	expect(screen.queryByRole("progressbar")).toBeNull();
	// The primary action becomes Relaunch AO, and retry restarts AO rather than
	// re-invoking install() against a Squirrel that cannot be reset in-process.
	await userEvent.click(screen.getByRole("button", { name: "Relaunch" }));
	expect(updRelaunch).toHaveBeenCalledTimes(1);
	expect(updInstall).toHaveBeenCalledTimes(1);
});

it("hides the install-on-quit line once preparation fails", async () => {
	const install = deferredInstall();
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3", releaseNotes: "Safer updates" });
	await screen.findByText("Safer updates");
	// Shown while nothing has failed: install-on-quit is still armed.
	expect(screen.getByText(/also installs when you quit/)).toBeVisible();
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	await act(async () => install.reject(new Error("Couldn't finish preparing the update. AO stayed open, so nothing changed. Retry to try again.")));
	// The main process turned off install-on-quit on failure, so the promise is
	// gone rather than contradicting the error.
	expect(screen.getByRole("alert")).toBeVisible();
	expect(screen.queryByText(/also installs when you quit/)).toBeNull();
});

it.each(["before", "after"])("restores install confirmation when native readiness arrives %s the failed IPC reply", async (order) => {
	const install = deferredInstall();
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3", releaseNotes: "Safer updates" });
	await screen.findByText("Safer updates");
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	const ready = () => act(() => updOnStatus.mock.calls[0][0]({ state: "downloaded", version: "1.2.3", staged: { version: "1.2.3", stagedAt: 1, escalated: false } }));
	if (order === "before") ready();
	await act(async () => install.reject(new Error("Couldn't finish preparing the update. Relaunch AO to try again.")));
	if (order === "after") {
		expect(screen.getByRole("button", { name: "Relaunch" })).toBeVisible();
		ready();
	}
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
	expect(updInstall).toHaveBeenCalledTimes(1);
	expect(updRelaunch).not.toHaveBeenCalled();
	updInstall.mockResolvedValue(undefined);
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	expect(updInstall).toHaveBeenCalledTimes(2);
});

it("allows cancelling after preparation fails", async () => {
	updInstall.mockRejectedValue(new Error("Preparation failed"));
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3" });
	await screen.findByText(/^v1\.2\.3/);
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	await screen.findByRole("alert");
	await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(useUiStore.getState().updateInstallPromptOpen).toBe(false);
});

it.each(["resolve", "reject"] as const)("ignores an install %s after unmount", async (result) => {
	const install = deferredInstall();
	useUiStore.setState({ updateInstallPromptOpen: true });
	const view = renderDialog({ state: "downloaded", version: "1.2.3" });
	await screen.findByText(/^v1\.2\.3/);
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	view.unmount();
	// A subsequent dialog must not be closed by the previous mount's promise.
	renderDialog({ state: "downloaded", version: "1.2.3" });
	await act(async () => {
		if (result === "resolve") install.resolve();
		else install.reject(new Error("Preparation failed"));
	});
	expect(useUiStore.getState().updateInstallPromptOpen).toBe(true);
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByRole("button", { name: "Restart" })).toBeEnabled();
});

it("renders recovery details as plain text", async () => {
	const message = "<strong>Fix folder permissions</strong> " + "x".repeat(900);
	updInstall.mockRejectedValue(new Error(message));
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3" });
	await screen.findByText(/^v1\.2\.3/);
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	const alert = await screen.findByRole("alert");
	expect(alert).toHaveTextContent(message);
	expect(alert.querySelector("strong")).toBeNull();
	expect(alert.lastElementChild?.textContent).toBe(message);
});

// Settings treats text past 1000 characters as a dump; the dialog must not
// truncate it first and show the first 1000 characters instead (#5755).
it("keeps only the heading for overlong recovery details (#5755)", async () => {
	updInstall.mockRejectedValue(new Error("Fix folder permissions " + "x".repeat(1500)));
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3" });
	await screen.findByText(/^v1\.2\.3/);
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	const alert = await screen.findByRole("alert");
	expect(alert).toHaveTextContent("Couldn't prepare the update. Try again.");
	expect(alert).not.toHaveTextContent(/Fix folder permissions/);
	expect(alert.children).toHaveLength(1);
});

it("keeps only the heading when the install rejects with an updater dump (#5755)", async () => {
	updInstall.mockRejectedValue(new Error(
		"Error invoking remote method 'updates:install': Error: HttpError: 504 Gateway Time-out\nHeaders: {\"set-cookie\": \"_gh_sess=abc123\"}",
	));
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({ state: "downloaded", version: "1.2.3" });
	await screen.findByText(/^v1\.2\.3/);
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	const alert = await screen.findByRole("alert");
	expect(alert).toHaveTextContent("Couldn't prepare the update. Try again.");
	expect(alert).not.toHaveTextContent(/HttpError|set-cookie/);
	expect(alert.children).toHaveLength(1);
});

it("shows the install failure in the person's language when the status describes it (#5755)", async () => {
	let emit: (status: UpdateStatus) => void = () => undefined;
	updOnStatus.mockImplementation((listener: typeof emit) => {
		emit = listener;
		return () => undefined;
	});
	const message = "Couldn't install the update — the update server timed out. Try again in a few minutes.";
	updInstall.mockImplementation(async () => {
		act(() => emit({ state: "error", message, errorInfo: { kind: "timeout", phase: "install" } }));
		throw new Error(`Error invoking remote method 'updates:install': Error: ${message}`);
	});
	await appI18n.changeLanguage("ja");
	try {
		useUiStore.setState({ updateInstallPromptOpen: true });
		renderDialog({ state: "downloaded", version: "1.2.3" });
		const confirm = await screen.findByRole("button", { name: appI18n.t("update.restart.confirm") });
		await userEvent.click(confirm);

		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent(
			"アップデートをインストールできませんでした — アップデートサーバーの応答がタイムアウトしました。数分後にもう一度お試しください。",
		);
		expect(alert).not.toHaveTextContent("Couldn't install");
	} finally {
		await appI18n.changeLanguage("en");
	}
});

it("shows the replacement build and requires another explicit confirmation", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	updInstall.mockResolvedValueOnce({ state: "confirmation-required", version: "2.2.0", releaseNotes: "New release B" });
	renderDialog({ state: "downloaded", version: "2.1.0", releaseNotes: "Old release A" });
	await screen.findByText("Old release A");
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	expect(updInstall).toHaveBeenCalledWith("2.1.0");
	expect(await screen.findByText("New release B")).toBeVisible();
	expect(screen.getByText("v2.2.0 is ready. It also installs when you quit.")).toBeVisible();
	expect(screen.queryByText("Old release A")).toBeNull();
	expect(useUiStore.getState().updateInstallPromptOpen).toBe(true);
	expect(updInstall).toHaveBeenCalledTimes(1);
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	expect(updInstall).toHaveBeenLastCalledWith("2.2.0");
	expect(useUiStore.getState().updateInstallPromptOpen).toBe(false);
});

it("does not reuse old release notes when a replacement has none and allows cancelling", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	updInstall.mockResolvedValueOnce({ state: "confirmation-required", version: "2.2.0" });
	renderDialog({ state: "downloaded", version: "2.1.0", releaseNotes: "Old release A" });
	await screen.findByText("Old release A");
	await userEvent.click(screen.getByRole("button", { name: "Restart" }));
	expect(await screen.findByText("v2.2.0 is ready. It also installs when you quit.")).toBeVisible();
	expect(screen.queryByText("Old release A")).toBeNull();
	expect(screen.getByRole("status")).toHaveTextContent("restart again");
	await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(updInstall).toHaveBeenCalledTimes(1);
	expect(useUiStore.getState().updateInstallPromptOpen).toBe(false);
});

it("pairs the staged build with its own notes while a newer build downloads (#6607)", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({
		state: "downloading",
		version: "2.1.0",
		percent: 40,
		releaseNotes: "Newer build notes",
		staged: { version: "2.0.0", stagedAt: 1, escalated: false, releaseNotes: "Staged build notes" },
	});
	expect(await screen.findByText(/Staged build notes/)).toBeVisible();
	expect(screen.queryByText(/Newer build notes/)).toBeNull();
});

it("signals scrollable release notes with edge fades and a visible thin scrollbar", async () => {
	useUiStore.setState({ updateInstallPromptOpen: true });
	renderDialog({
		state: "downloaded",
		version: "0.15.10-nightly.202612041020",
		releaseNotes: "**Changes in this nightly**\n\n- First change\n- Second change\n- Third change",
	});

	const heading = await screen.findByText("Changes in this nightly");
	const scroller = heading.closest<HTMLElement>(".edge-fade");
	expect(scroller).not.toBeNull();
	expect(scroller).toHaveClass("edge-fade", "harness-list-scrollbar");

	Object.defineProperty(scroller!, "scrollHeight", { configurable: true, value: 600 });
	Object.defineProperty(scroller!, "clientHeight", { configurable: true, value: 300 });
	Object.defineProperty(scroller!, "scrollTop", { configurable: true, writable: true, value: 0 });
	fireEvent.scroll(scroller!);
	expect(scroller).not.toHaveAttribute("data-fade-start");
	expect(scroller).toHaveAttribute("data-fade-end");

	scroller!.scrollTop = 120;
	fireEvent.scroll(scroller!);
	expect(scroller).toHaveAttribute("data-fade-start");
	expect(scroller).toHaveAttribute("data-fade-end");

	scroller!.scrollTop = 300;
	fireEvent.scroll(scroller!);
	expect(scroller).toHaveAttribute("data-fade-start");
	expect(scroller).not.toHaveAttribute("data-fade-end");
});
