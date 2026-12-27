import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import type { CloudCpBillingSummary, CloudCpNudges } from "../../lib/cloud-cp/types";
import { resetNudgeLedgerForTest, useNudgeLedger } from "../../lib/nudges/ledger";
import { useCloudSuggestionsStore } from "../../lib/cloud-suggestions/store";
import { useUiStore } from "../../stores/ui-store";
import { CloudChatNudge, NudgeTipsSettingRow, TryCloudNudge, UsageNudge } from "./Nudges";

const NOW = Date.now();
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

const mocks = vi.hoisted(() => ({
	client: { getBilling: vi.fn(), me: vi.fn(), getPublicFreeCloud: vi.fn(), listProjects: vi.fn(), setCreditOverflow: vi.fn(), setSessionPausedAutoResume: vi.fn(), resumeSession: vi.fn() },
	capture: vi.fn(async (_event: string, _properties?: Record<string, unknown>) => true),
	status: "authenticated" as "authenticated" | "unauthenticated" | "loading",
	role: "owner",
	nudges: { enabled: true } as CloudCpNudges | undefined,
	cloudEnabled: true,
	localSessions: 6,
	cloudProjects: [] as unknown[],
	cloudProjectsReady: true,
	workspaces: [] as unknown[],
	navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: mocks.cloudEnabled }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: mocks.status, signIn: vi.fn() }) }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: mocks.client, ready: mocks.status === "authenticated", baseUrl: "https://cp.test", userId: "user-1" }),
}));
vi.mock("../../hooks/useCloudOrg", () => ({
	useCloudOrg: () => ({ org: { id: "org-1", role: mocks.role, offering: { providers: ["freestyle"], defaultProvider: "freestyle", billingMode: "self_serve", kind: "b2c", features: [], nudges: mocks.nudges } } }),
}));
vi.mock("../../lib/telemetry", async (original) => ({ ...(await original<typeof import("../../lib/telemetry")>()), captureRendererEvent: mocks.capture }));
vi.mock("../../hooks/useWorkspaceQuery", async (original) => ({
	...(await original<typeof import("../../hooks/useWorkspaceQuery")>()),
	useWorkspaceQuery: (options: { includeCloud?: boolean } = {}) => ({
		data: options.includeCloud === false
			? [{ id: "local", name: "local", kind: "project", sessions: Array.from({ length: mocks.localSessions }, (_, i) => ({ id: `s${i}`, kind: "worker" })) }]
			: mocks.workspaces,
	}),
	useCloudProjectsQuery: () => ({ data: mocks.cloudProjects, isPending: !mocks.cloudProjectsReady, isSuccess: mocks.cloudProjectsReady }),
}));

const starter = { plan: "starter", maxActiveSandboxes: 8, maxRunningSandboxes: 2, orchestratorSlots: 1, windowHours: 6, windowSessionHours: 6, weeklySessionHours: 20, manualResetsPerMonth: 1 };
const pro = { ...starter, plan: "pro", maxRunningSandboxes: 8, weeklySessionHours: 80 };

function billing(overrides: Partial<CloudCpBillingSummary> = {}, used: { window?: number; week?: number } = {}): CloudCpBillingSummary {
	return {
		enabled: true, exempt: false, billingMode: "self_serve", plan: "starter", entitled: true, subscriptionStatus: "active",
		currentPeriodEnd: new Date(NOW + 10 * DAY).toISOString(), limits: starter,
		plans: [{ name: "starter", id: "p1", limits: starter }, { name: "pro", id: "p2", limits: pro }],
		usage: {
			windowUsedMinutes: used.window ?? 0, windowLimitMinutes: 360, windowHours: 6, windowResetsAt: new Date(NOW + 2 * HOUR).toISOString(),
			weeklyUsedMinutes: used.week ?? 0, weeklyLimitMinutes: 1200, weeklyResetsAt: new Date(NOW + 3 * DAY).toISOString(),
			manualResetsAllowed: 1, manualResetsUsed: 0, activeOrchestrators: 0, activeWorkers: 0, runningOrchestrators: 0, runningWorkers: 0,
		},
		...overrides,
	};
}

function renderWith(node: ReactNode) {
	return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
}

function events(name: string) {
	return mocks.capture.mock.calls.filter(([event]) => event === name).map(([, props]) => props);
}

/** The open chat reads the plan's usage every 60 s, up to 20% later (cloudPoll's jitter). */
const LONGEST_USAGE_WAIT_MS = 73_000;

describe("in-app nudges", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		vi.clearAllMocks();
		window.localStorage.clear();
		resetNudgeLedgerForTest();
		useCloudSuggestionsStore.setState({ visible: [] });
		mocks.status = "authenticated";
		mocks.role = "owner";
		mocks.nudges = { enabled: true };
		mocks.cloudEnabled = true;
		mocks.localSessions = 6;
		mocks.cloudProjects = [];
		mocks.cloudProjectsReady = true;
		mocks.workspaces = [];
		mocks.client.getPublicFreeCloud.mockResolvedValue({ enabled: true, minutesTotal: 60, tryCloud: true });
		mocks.client.me.mockResolvedValue({ user: { id: "user-1" }, organizations: [] });
	});

	describe("Cloud chat composer", () => {
		it("warns at 75% with the reset time, and a dismissal holds for the window", async () => {
			mocks.client.getBilling.mockResolvedValue(billing({}, { window: 270 }));
			const { unmount } = renderWith(<CloudChatNudge shared={false} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveAttribute("data-nudge", "info");
			expect(band).toHaveTextContent(/You've used 75% of this 6-hour window of cloud time\. Resets at .+\./);
			await waitFor(() => expect(events("ao.renderer.nudge_shown")).toEqual([{ nudge: "near_limit", surface: "chat", level: "warn", scope: "window", plan: "starter" }]));
			fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
			expect(screen.queryByTestId("nudge-composer-band")).toBeNull();
			expect(events("ao.renderer.nudge_dismissed")).toHaveLength(1);
			unmount();
			renderWith(<CloudChatNudge shared={false} />);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(screen.queryByTestId("nudge-composer-band")).toBeNull();
		});

		it("See usage opens Usage on Cloud > AO Cloud, not Plans", async () => {
			useUiStore.setState({ settingsModal: null });
			mocks.client.getBilling.mockResolvedValue(billing({}, { window: 270 }));
			renderWith(<CloudChatNudge shared={false} />);
			fireEvent.click(await screen.findByRole("button", { name: "See usage" }));
			expect(mocks.navigate).toHaveBeenCalledWith({ to: "/usage", search: { scope: "cloud", view: "aoCloud" } });
			expect(events("ao.renderer.nudge_clicked")).toEqual([expect.objectContaining({ action: "see_usage" })]);
			expect(useUiStore.getState().settingsModal).toBeNull();
		});

		it("without a reset time, a dismissal holds for the window's length, not for good", async () => {
			const noReset = billing({}, { window: 270 });
			delete noReset.usage!.windowResetsAt;
			mocks.client.getBilling.mockResolvedValue(noReset);
			renderWith(<CloudChatNudge shared={false} />);
			fireEvent.click(await screen.findByRole("button", { name: "Dismiss" }));
			const [entry] = Object.values(useNudgeLedger.getState().entries);
			expect(entry?.never).toBeUndefined();
			expect((entry?.snoozedUntil ?? 0) - Date.now()).toBeGreaterThan(5.9 * HOUR);
			expect((entry?.snoozedUntil ?? 0) - Date.now()).toBeLessThanOrEqual(6 * HOUR);
		});

		it("urges at 90% with minutes left and Upgrade plan", async () => {
			mocks.client.getBilling.mockResolvedValue(billing({}, { window: 330 }));
			renderWith(<CloudChatNudge shared={false} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveAttribute("data-nudge", "warn");
			expect(band).toHaveTextContent("91% of this 6-hour window used");
			expect(band).toHaveTextContent("About 30 minutes of cloud time left.");
			// See usage is an underlined link, as on the 75% strip, never muted text that reads as plain text.
			expect(screen.getByRole("button", { name: "See usage" })).toHaveClass("underline");
			fireEvent.click(screen.getByRole("button", { name: "See usage" }));
			expect(mocks.navigate).toHaveBeenCalledWith({ to: "/usage", search: { scope: "cloud", view: "aoCloud" } });
			fireEvent.click(screen.getByRole("button", { name: "Upgrade plan" }));
			expect(events("ao.renderer.nudge_clicked")).toEqual([
				expect.objectContaining({ action: "see_usage", level: "urgent" }),
				expect.objectContaining({ action: "upgrade", level: "urgent" }),
			]);
			expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "billing" });
		});

		it("names the week when it is the tighter one, and offers Upgrade plan whatever the person's role", async () => {
			// Every account is one person's own: no admin to ask.
			mocks.role = "member";
			mocks.client.getBilling.mockResolvedValue(billing({}, { week: 1100 }));
			renderWith(<CloudChatNudge shared={false} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveTextContent("91% of this week's cloud hours used");
			expect(band).toHaveTextContent("Pro has 4× the hours.");
			expect(band).not.toHaveTextContent(/admin/i);
			expect(screen.getByRole("button", { name: "Upgrade plan" })).toBeInTheDocument();
		});

		it("at the limit says when agents resume, cannot be dismissed, and offers no credits without them", async () => {
			mocks.client.getBilling.mockResolvedValue(billing({}, { window: 360 }));
			renderWith(<CloudChatNudge shared={false} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveAttribute("data-nudge", "full");
			expect(band).toHaveTextContent("You've reached this 6-hour window's limit");
			expect(band).toHaveTextContent(/Cloud agents are paused until .+\. Local agents keep working\./);
			expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
			expect(band).not.toHaveTextContent(/credit/i);
		});

		it("at the limit offers Continue on credits when credits are on, and it turns running on credits on", async () => {
			const credits = { enabled: true, balance: 12, balanceMinutes: 720, pendingMinutes: 0, overflowEnabled: false, low: false };
			mocks.client.getBilling.mockResolvedValue(billing({ credits }, { window: 360 }));
			mocks.client.setCreditOverflow.mockImplementation(async () => {
				mocks.client.getBilling.mockResolvedValue(billing({ credits: { ...credits, overflowEnabled: true } }, { window: 360 }));
				return { enabled: true };
			});
			renderWith(<CloudChatNudge shared={false} />);
			fireEvent.click(await screen.findByRole("button", { name: "Continue on credits" }));
			await waitFor(() => expect(mocks.client.setCreditOverflow).toHaveBeenCalledWith("org-1", true));
			expect(events("ao.renderer.nudge_clicked")).toEqual([expect.objectContaining({ action: "continue_on_credits", level: "full" })]);
			// Running on credits, nothing is paused: the strip goes.
			await waitFor(() => expect(screen.queryByTestId("nudge-composer-band")).toBeNull());
		});

		it("says nothing is paused once it runs on credits, and offers no credits with none left", async () => {
			const credits = { enabled: true, balance: 12, balanceMinutes: 720, pendingMinutes: 0, overflowEnabled: true, low: false };
			mocks.client.getBilling.mockResolvedValue(billing({ credits }, { window: 360 }));
			const on = renderWith(<CloudChatNudge shared={false} />);
			await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(screen.queryByTestId("nudge-composer-band")).toBeNull();
			on.unmount();

			mocks.client.getBilling.mockResolvedValue(billing({ credits: { ...credits, overflowEnabled: false, balance: 0, balanceMinutes: 0 } }, { window: 360 }));
			renderWith(<CloudChatNudge shared={false} />);
			await screen.findByTestId("nudge-composer-band");
			expect(screen.queryByRole("button", { name: "Continue on credits" })).toBeNull();
		});

		it("shows nothing to a guest, for Free, or while the control plane has nudges off", async () => {
			mocks.client.getBilling.mockResolvedValue(billing({}, { window: 360 }));
			const guest = renderWith(<CloudChatNudge shared />);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(screen.queryByTestId("nudge-composer-band")).toBeNull();
			guest.unmount();

			mocks.nudges = undefined;
			const off = renderWith(<CloudChatNudge shared={false} />);
			await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
			expect(screen.queryByTestId("nudge-composer-band")).toBeNull();
			off.unmount();

			mocks.nudges = { enabled: true };
			mocks.client.getBilling.mockResolvedValue(billing({ entitled: false, plan: "free" }, { window: 360 }));
			renderWith(<CloudChatNudge shared={false} />);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(screen.queryByTestId("nudge-composer-band")).toBeNull();
		});

		it("shows nothing in a chat of another org than the selected one, and does not poll for it", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				mocks.client.getBilling.mockResolvedValue(billing({}, { window: 360 }));
				renderWith(<CloudChatNudge shared={false} orgId="org-2" />);
				await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalledTimes(1));
				await vi.advanceTimersByTimeAsync(LONGEST_USAGE_WAIT_MS);
				expect(mocks.client.getBilling).toHaveBeenCalledTimes(1);
				expect(screen.queryByTestId("nudge-composer-band")).toBeNull();
			} finally {
				vi.useRealTimers();
			}
		});

		it("does not keep reading usage for a Free org, which never gets a warning", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				mocks.client.getBilling.mockResolvedValue(billing({ entitled: false, plan: "free" }, { window: 360 }));
				renderWith(<CloudChatNudge shared={false} orgId="org-1" />);
				await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalledTimes(1));
				await vi.advanceTimersByTimeAsync(LONGEST_USAGE_WAIT_MS);
				expect(mocks.client.getBilling).toHaveBeenCalledTimes(1);
			} finally {
				vi.useRealTimers();
			}
		});

		it("reads the plan's usage again while the chat stays open", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			try {
				mocks.client.getBilling.mockResolvedValue(billing({}, { window: 200 }));
				renderWith(<CloudChatNudge shared={false} />);
				await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalledTimes(1));
				mocks.client.getBilling.mockResolvedValue(billing({}, { window: 330 }));
				await vi.advanceTimersByTimeAsync(LONGEST_USAGE_WAIT_MS);
				expect(await screen.findByTestId("nudge-composer-band")).toHaveAttribute("data-nudge", "warn");
			} finally {
				vi.useRealTimers();
			}
		});

		it("tells an admin what the next plan adds when the week is nearly used", async () => {
			mocks.client.getBilling.mockResolvedValue(billing({}, { week: 1100 }));
			renderWith(<CloudChatNudge shared={false} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveTextContent(/About 1\.7 hours left until .+\. Pro has 4× the hours\./);
		});
	});

	describe("a Cloud session the plan's usage limit paused", () => {
		const resetsAt = new Date(NOW + 2 * HOUR).toISOString();

		it("shows the limit reached with its reset, its offers, and Stop auto-resume, which it turns off and back on", async () => {
			mocks.client.getBilling.mockResolvedValue(billing());
			mocks.client.setSessionPausedAutoResume.mockImplementation(async (_org: string, sessionId: string, enabled: boolean) => ({ sessionId, autoResume: enabled }));
			renderWith(<CloudChatNudge shared={false} orgId="org-1" sessionId="session-1" planPause={{ scope: "window", resetsAt, autoResume: true }} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveAttribute("data-nudge", "full");
			// The window's length comes with the billing read.
			await waitFor(() => expect(band).toHaveTextContent("You've reached this 6-hour window's limit"));
			expect(band).toHaveTextContent(/Cloud agents are paused until .+\. This session picks its work back up after the limit resets\./);
			expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
			expect(await screen.findByRole("button", { name: "Upgrade plan" })).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "See usage" })).toBeInTheDocument();

			fireEvent.click(screen.getByRole("button", { name: "Stop auto-resume" }));
			await waitFor(() => expect(mocks.client.setSessionPausedAutoResume).toHaveBeenCalledWith("org-1", "session-1", false));
			expect(await screen.findByRole("button", { name: "Resume automatically" })).toBeInTheDocument();
			expect(band).toHaveTextContent("Auto-resume is off: resume this session yourself.");
			expect(events("ao.renderer.nudge_clicked")).toEqual([expect.objectContaining({ action: "stop_auto_resume", level: "full", scope: "window" })]);

			fireEvent.click(screen.getByRole("button", { name: "Resume automatically" }));
			await waitFor(() => expect(mocks.client.setSessionPausedAutoResume).toHaveBeenLastCalledWith("org-1", "session-1", true));
			expect(await screen.findByRole("button", { name: "Stop auto-resume" })).toBeInTheDocument();
		});

		it("shows even with near-limit warnings off, and says so when the change fails", async () => {
			mocks.nudges = undefined;
			mocks.client.getBilling.mockResolvedValue(billing());
			mocks.client.setSessionPausedAutoResume.mockRejectedValue(new Error("offline"));
			renderWith(<CloudChatNudge shared={false} orgId="org-1" sessionId="session-1" planPause={{ scope: "week", resetsAt, autoResume: true }} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveTextContent("You've reached this week's limit");
			fireEvent.click(screen.getByRole("button", { name: "Stop auto-resume" }));
			expect(await screen.findByText("Couldn't change auto-resume. Try again.")).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Stop auto-resume" })).toBeInTheDocument();
		});

		it("offers Resume now but no auto-resume when the control plane does not say (an idle session, or an older control plane)", async () => {
			mocks.client.getBilling.mockResolvedValue(billing());
			mocks.client.resumeSession.mockResolvedValue({});
			renderWith(<CloudChatNudge shared={false} orgId="org-1" sessionId="session-1" planPause={{ scope: "window" }} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveTextContent("Cloud agents are paused until the limit resets. Local agents keep working.");
			expect(screen.queryByRole("button", { name: "Stop auto-resume" })).toBeNull();
			expect(screen.queryByRole("button", { name: "Resume automatically" })).toBeNull();
			// Nothing resumes it on its own (paused while idle): the person resumes it here.
			fireEvent.click(await screen.findByRole("button", { name: "Resume now" }));
			await waitFor(() => expect(mocks.client.resumeSession).toHaveBeenCalledWith("org-1", "session-1"));
		});

		it("keeps each session's answer to itself: switching chats never carries one session's Stop to another", async () => {
			mocks.client.getBilling.mockResolvedValue(billing());
			mocks.client.setSessionPausedAutoResume.mockResolvedValue({ sessionId: "session-a", autoResume: false });
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const chat = (sessionId: string) => (
				<QueryClientProvider client={queryClient}>
					<CloudChatNudge shared={false} orgId="org-1" sessionId={sessionId} planPause={{ scope: "window", resetsAt, autoResume: true }} />
				</QueryClientProvider>
			);
			const view = render(chat("session-a"));
			fireEvent.click(await screen.findByRole("button", { name: "Stop auto-resume" }));
			expect(await screen.findByRole("button", { name: "Resume automatically" })).toBeInTheDocument();
			view.rerender(chat("session-b"));
			expect(screen.getByRole("button", { name: "Stop auto-resume" })).toBeInTheDocument();
			expect(screen.getByTestId("nudge-composer-band")).toHaveTextContent("This session picks its work back up after the limit resets.");
			expect(screen.queryByRole("button", { name: "Resume now" })).toBeNull();
		});

		it("says the limit has reset, and keeps Resume now, once a pause nothing resumes outlives its reset", async () => {
			mocks.client.getBilling.mockResolvedValue(billing());
			mocks.client.resumeSession.mockResolvedValue({});
			const past = new Date(NOW - HOUR).toISOString();
			const view = renderWith(<CloudChatNudge shared={false} orgId="org-1" sessionId="session-1" planPause={{ scope: "window", resetsAt: past, autoResume: false }} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveTextContent("The limit has reset. Resume this session to continue.");
			expect(band).not.toHaveTextContent("paused until");
			expect(await screen.findByRole("button", { name: "Resume now" })).toBeInTheDocument();
			view.unmount();

			// Paused while idle (no auto-resume to speak of): the same.
			renderWith(<CloudChatNudge shared={false} orgId="org-1" sessionId="session-2" planPause={{ scope: "window", resetsAt: past }} />);
			expect(await screen.findByTestId("nudge-composer-band")).toHaveTextContent("The limit has reset. Resume this session to continue.");
		});

		it("keeps saying when work resumes past the reset while auto-resume is on: the control plane resumes it once the plan admits it", async () => {
			mocks.client.getBilling.mockResolvedValue(billing());
			const past = new Date(NOW - HOUR).toISOString();
			renderWith(<CloudChatNudge shared={false} orgId="org-1" sessionId="session-1" planPause={{ scope: "window", resetsAt: past, autoResume: true }} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveTextContent("This session picks its work back up after the limit resets.");
			expect(screen.queryByRole("button", { name: "Resume now" })).toBeNull();
		});

		it("does not call a session resumed meanwhile a failure (409 SESSION_NOT_PLAN_PAUSED)", async () => {
			mocks.client.getBilling.mockResolvedValue(billing());
			mocks.client.setSessionPausedAutoResume.mockRejectedValue(Object.assign(new Error("not plan paused"), { code: "SESSION_NOT_PLAN_PAUSED", status: 409 }));
			renderWith(<CloudChatNudge shared={false} orgId="org-1" sessionId="session-1" planPause={{ scope: "window", resetsAt, autoResume: true }} />);
			fireEvent.click(await screen.findByRole("button", { name: "Stop auto-resume" }));
			await waitFor(() => expect(mocks.client.setSessionPausedAutoResume).toHaveBeenCalled());
			await waitFor(() => expect(screen.getByRole("button", { name: "Stop auto-resume" })).toBeEnabled());
			expect(screen.queryByText("Couldn't change auto-resume. Try again.")).toBeNull();
		});

		it("offers Resume now once auto-resume is off, and says when the plan still refuses it", async () => {
			mocks.client.getBilling.mockResolvedValue(billing());
			mocks.client.resumeSession.mockRejectedValueOnce(Object.assign(new Error("limit"), { code: "WINDOW_LIMIT_REACHED", status: 429 }));
			renderWith(<CloudChatNudge shared={false} orgId="org-1" sessionId="session-1" planPause={{ scope: "window", resetsAt, autoResume: false }} />);
			fireEvent.click(await screen.findByRole("button", { name: "Resume now" }));
			await waitFor(() => expect(mocks.client.resumeSession).toHaveBeenCalledWith("org-1", "session-1"));
			expect(await screen.findByText("Still at the plan's limit. Try again once it resets.")).toBeInTheDocument();

			mocks.client.resumeSession.mockResolvedValueOnce({});
			fireEvent.click(screen.getByRole("button", { name: "Resume now" }));
			await waitFor(() => expect(mocks.client.resumeSession).toHaveBeenCalledTimes(2));
			await waitFor(() => expect(screen.queryByText("Still at the plan's limit. Try again once it resets.")).toBeNull());
		});

		it("shows no plan offers for another org's chat, and nothing to a guest", async () => {
			mocks.client.getBilling.mockResolvedValue(billing());
			const other = renderWith(<CloudChatNudge shared={false} orgId="org-2" sessionId="session-1" planPause={{ scope: "window", resetsAt, autoResume: false }} />);
			const band = await screen.findByTestId("nudge-composer-band");
			expect(band).toHaveTextContent("Auto-resume is off");
			// Another org's usage is not read here, so the title does not guess the window's length.
			expect(band).toHaveTextContent("You've reached this usage window's limit");
			expect(screen.queryByRole("button", { name: "Upgrade plan" })).toBeNull();
			expect(screen.getByRole("button", { name: "Resume automatically" })).toBeInTheDocument();
			other.unmount();

			renderWith(<CloudChatNudge shared orgId="org-1" sessionId="session-1" planPause={{ scope: "window", resetsAt, autoResume: true }} />);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(screen.queryByTestId("nudge-composer-band")).toBeNull();
		});
	});

	describe("Usage page", () => {
		it("suggests the next plan to the signed-in person, whatever their role, when the account keeps reaching its limits", async () => {
			mocks.role = "member";
			mocks.client.getBilling.mockResolvedValue(billing({ nudgeSignals: { limitDays: 3, windowDays: 7 } }));
			renderWith(<UsageNudge />);
			const row = await screen.findByTestId("nudge-upgrade-row");
			expect(row).toHaveTextContent("Your cloud agents hit the Starter limit on 3 days this week");
			expect(row).toHaveTextContent("Pro has 4× the hours and runs 8 agents at once.");
			expect(screen.getByRole("button", { name: "See Pro" })).toBeInTheDocument();
		});

		it("steps aside while a cloud suggestion is on screen, and when tips are off", async () => {
			mocks.client.getBilling.mockResolvedValue(billing({ nudgeSignals: { limitDays: 3, windowDays: 7 } }));
			useCloudSuggestionsStore.setState({ visible: [{ ruleId: "parallel_sessions", surface: "session_list" } as never] });
			const onScreen = renderWith(<UsageNudge />);
			await waitFor(() => expect(mocks.client.getBilling).toHaveBeenCalled());
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(onScreen.queryByTestId("nudge-upgrade-row")).toBeNull();
			onScreen.unmount();

			useCloudSuggestionsStore.setState({ visible: [] });
			useNudgeLedger.getState().setTipsEnabled(false);
			renderWith(<UsageNudge />);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(screen.queryByTestId("nudge-upgrade-row")).toBeNull();
		});

		it("falls back to the plan's usage once it is urgent", async () => {
			mocks.client.getBilling.mockResolvedValue(billing({}, { window: 340 }));
			renderWith(<UsageNudge />);
			expect(await screen.findByTestId("nudge-near-limit-row")).toHaveTextContent("94% of this 6-hour window used");
		});

		it("at the limit offers Continue on credits beside Upgrade plan when credits are on", async () => {
			const credits = { enabled: true, balance: 3, balanceMinutes: 180, pendingMinutes: 0, overflowEnabled: false, low: false };
			mocks.client.getBilling.mockResolvedValue(billing({ credits }, { window: 360 }));
			mocks.client.setCreditOverflow.mockRejectedValue(new Error("down"));
			renderWith(<UsageNudge />);
			const row = await screen.findByTestId("nudge-near-limit-row");
			expect(screen.getByRole("button", { name: "Upgrade plan" })).toBeInTheDocument();
			fireEvent.click(screen.getByRole("button", { name: "Continue on credits" }));
			await waitFor(() => expect(row).toHaveTextContent("Couldn't turn on credits. Try again."));
		});
	});

	describe("New chat", () => {
		it("offers Try Cloud to a local user after a few tasks; Try Cloud opens Add Project on Cloud", async () => {
			const before = useUiStore.getState().createCloudProjectNonce;
			renderWith(<TryCloudNudge />);
			const line = await screen.findByTestId("nudge-try-cloud");
			expect(line).toHaveTextContent("Run this in the cloud: it keeps working when your laptop sleeps.");
			fireEvent.click(screen.getByRole("button", { name: "Try Cloud" }));
			expect(useUiStore.getState().createCloudProjectNonce).toBe(before + 1);
		});

		it("is gone for good once dismissed, and never shows to someone with a Cloud project or few tasks", async () => {
			const first = renderWith(<TryCloudNudge />);
			fireEvent.click(await screen.findByRole("button", { name: "Don't show again" }));
			expect(screen.queryByTestId("nudge-try-cloud")).toBeNull();
			first.unmount();
			renderWith(<TryCloudNudge />);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(screen.queryByTestId("nudge-try-cloud")).toBeNull();

			window.localStorage.clear();
			resetNudgeLedgerForTest();
			mocks.cloudProjects = [{ id: "p" }];
			const withProject = renderWith(<TryCloudNudge />);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(withProject.queryByTestId("nudge-try-cloud")).toBeNull();
			withProject.unmount();

			mocks.cloudProjects = [];
			mocks.localSessions = 2;
			const fresh = renderWith(<TryCloudNudge />);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(fresh.queryByTestId("nudge-try-cloud")).toBeNull();
		});

		it("signed out, shows only when the deployment's public read allows it", async () => {
			mocks.status = "unauthenticated";
			renderWith(<TryCloudNudge />);
			expect(await screen.findByTestId("nudge-try-cloud")).toBeInTheDocument();
		});
	});

	it("Settings switch turns the promotional nudges off", async () => {
		renderWith(<NudgeTipsSettingRow />);
		const toggle = screen.getByRole("switch", { name: "Tips about Orchestrator Cloud and plans" });
		expect(toggle).toBeChecked();
		fireEvent.click(toggle);
		expect(useNudgeLedger.getState().tipsEnabled).toBe(false);
	});
});
