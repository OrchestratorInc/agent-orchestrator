import { act, fireEvent, render as rtlRender, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	BrowserPanel,
	BrowserPanelView,
	restrictBrowserTopTabDragToTabStrip,
	useBrowserAnnotationQueue,
} from "./BrowserPanel";
import { reorderBrowserTabs } from "../lib/browser-tab-order";
import { useBrowserView, type BrowserNavState } from "../hooks/useBrowserView";
import { useUiStore } from "../stores/ui-store";
import { aoBridge } from "../lib/bridge";
import type { WorkspaceSession } from "../types/workspace";
import { tabFadeClassName, tabWideActionTitleClassName } from "./TerminalTabFrame";
import { TooltipProvider } from "./ui/tooltip";
import type {
	BrowserAnnotationCancelPayload,
	BrowserAnnotationSubmitPayload,
} from "../../shared/browser-annotations";
import type { BrowserDownloadsState } from "../../shared/browser-downloads";
import type { BrowserProfileSwitchFailure } from "../../shared/browser-profiles";
import type { BrowserRuntimeState, BrowserTabState } from "../../main/browser-view-host";

function render(ui: ReactElement) {
	const queryClient = new QueryClient();
	return rtlRender(<TooltipProvider>{ui}</TooltipProvider>, {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});
}

const postMock = vi.hoisted(() => vi.fn());

vi.mock("../lib/api-client", () => ({
	apiClient: { POST: postMock },
	apiErrorMessage: (error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error !== null && "message" in error
			? String((error as { message: unknown }).message)
			: fallback,
}));

const uploadCloudAttachment = vi.hoisted(() => vi.fn());
vi.mock("../lib/cloud-attachments", () => ({ uploadCloudAttachment }));
const hostClient = vi.hoisted(() => vi.fn(() => ({ POST: postMock })));
vi.mock("../lib/host-clients", () => ({ clientForSessionHost: hostClient }));

const hookState = vi.hoisted(() => ({
	navigate: vi.fn(),
	goBack: vi.fn(),
	goForward: vi.fn(),
	reload: vi.fn(),
	stop: vi.fn(),
	findInPage: vi.fn(),
	stopFindInPage: vi.fn(),
	findOpenRequest: 0,
	findState: { viewId: "42:sess-1", tabId: "t1", query: "", activeMatchOrdinal: 0, matches: 0, finalUpdate: true },
	selectTab: vi.fn(),
	closeTab: vi.fn(),
	muteTab: vi.fn(),
	openTab: vi.fn(),
	reorderTabs: vi.fn(),
	closedTabs: [] as { id: string; title: string; url: string; favicon?: string }[],
	reopenClosedTab: vi.fn(),
	openDevTools: vi.fn(),
	closeDevTools: vi.fn(),
	reconnectRuntime: vi.fn(),
	devtoolsState: { viewId: "42:sess-1", open: false, activeTabId: "t1" },
	setAnnotationMode: vi.fn(),
	annotationAction: vi.fn(),
	annotationMode: false,
	annotationState: { count: 0, screenshotCount: 0, hasDraft: false } as { count: number; screenshotCount: number; hasDraft: boolean; stale?: true },
	runtimeState: { connected: true, connecting: false, rejected: false } as BrowserRuntimeState | null,
	tabs: [
		{ id: "t1", url: "", title: "", active: true },
	] as BrowserTabState[],
	activeTabId: "t1",
	tabNotice: "",
	agentBrowserActive: false,
	agentBrowserActivity: null as { active: boolean; action?: string; phase?: "started" | "finished"; tabId?: string } | null,
	profileState: { viewId: "42:sess-1", profileId: null as string | null, temporary: true },
	previewUrl: undefined as string | undefined,
	navState: {
		viewId: "42:sess-1",
		url: "",
		title: "",
		canGoBack: false,
		canGoForward: false,
		isLoading: false,
	} as BrowserNavState,
}));

vi.mock("../hooks/useBrowserRuntimeState", () => ({
	useBrowserRuntimeState: () => hookState.runtimeState,
}));

vi.mock("../hooks/useBrowserView", () => ({
	useBrowserView: (options: { previewUrl?: string }) => {
		hookState.previewUrl = options.previewUrl;
		return {
			viewId: "42:sess-1",
			navState: hookState.navState,
			slotRef: vi.fn(),
			navigate: hookState.navigate,
			goBack: hookState.goBack,
			goForward: hookState.goForward,
			reload: hookState.reload,
			stop: hookState.stop,
			findInPage: hookState.findInPage,
			stopFindInPage: hookState.stopFindInPage,
			findOpenRequest: hookState.findOpenRequest,
			findState: hookState.findState,
			tabs: hookState.tabs,
			activeTabId: hookState.activeTabId,
			tabNotice: hookState.tabNotice,
			selectTab: hookState.selectTab,
			closeTab: hookState.closeTab,
			muteTab: hookState.muteTab,
			openTab: hookState.openTab,
			reorderTabs: hookState.reorderTabs,
			closedTabs: hookState.closedTabs,
			reopenClosedTab: hookState.reopenClosedTab,
			agentBrowserActive: hookState.agentBrowserActive,
			agentBrowserActivity: hookState.agentBrowserActivity,
			profileState: hookState.profileState,
			devtoolsState: hookState.devtoolsState,
			openDevTools: hookState.openDevTools,
			closeDevTools: hookState.closeDevTools,
			annotationMode: hookState.annotationMode,
			annotationState: hookState.annotationState,
			setAnnotationMode: hookState.setAnnotationMode,
			annotationAction: hookState.annotationAction,
		};
	},
}));

const session: WorkspaceSession = {
	id: "sess-1",
	workspaceId: "ws-1",
	workspaceName: "my-app",
	title: "do the thing",
	provider: "claude-code",
	kind: "worker",
	branch: "feat/ns",
	status: "needs_input",
	updatedAt: "2026-06-15T00:00:00Z",
	prs: [],
};

it("reorders browser tabs around the drop target", () => {
	expect(reorderBrowserTabs(["t1", "t2", "t3"], "t1", "t3")).toEqual(["t2", "t3", "t1"]);
	expect(reorderBrowserTabs(["t1", "t2", "t3"], "t2", "missing")).toBeNull();
});

it("keeps a dragged browser tab inside the current tab strip bounds", () => {
	const activeNodeRect = { left: 650, right: 850 };
	const constrain = (left: number, right: number, x: number) =>
		restrictBrowserTopTabDragToTabStrip({
			activeNodeRect,
			containerNodeRect: { left, right },
			transform: { x, y: 24, scaleX: 1, scaleY: 1 },
		} as Parameters<typeof restrictBrowserTopTabDragToTabStrip>[0]);

	expect(constrain(600, 900, -300)).toMatchObject({ x: -50, y: 0 });
	expect(constrain(600, 900, 300)).toMatchObject({ x: 50, y: 0 });
	// A dock/resize transition can move the inspector while a drag is active.
	// Use the newly measured strip rather than the window, so the chip follows it.
	expect(constrain(760, 1060, -300)).toMatchObject({ x: 110, y: 0 });
});

const releaseDraft = vi.hoisted(() => {
	let release: (id: string, reason: "closed" | "discarded") => void;
	window.ao!.browser.onAnnotationReleased = (listener) => {
		release = listener;
		return () => undefined;
	};
	return (id: string, reason: "closed" | "discarded") => release(id, reason);
});

let annotationCount = 0;
function annotationPayload(
	body: string,
	options: { selector?: string; tag?: string; width?: number; height?: number } = {},
): BrowserAnnotationSubmitPayload {
	const selector = options.selector ?? "button";
	const tag = options.tag ?? "button";
	const width = options.width ?? 80;
	const height = options.height ?? 30;
	const now = "2026-06-15T00:00:00Z";
	return {
		viewId: "42:sess-1",
		tabId: "t1",
		pageKey: "http://localhost:5173/",
		sessionToken: "annotation-session-1",
		session: {
			version: 1,
			page: { url: "http://localhost:5173/", title: "Preview" },
			annotations: [
				{
					id: `annotation-${(annotationCount += 1)}`,
					number: 1,
					kind: "comment",
					body,
					target: {
						context: {
							url: "http://localhost:5173/",
							title: "Preview",
							tag,
							classes: [],
							selector,
							size: { width, height },
							rect: { x: 10, y: 20, width, height },
							computedStyle: {},
						},
					},
					adjustments: [],
					createdAt: now,
					updatedAt: now,
				},
			],
			screenshots: [],
		},
	};
}

function PersistentBrowserPanelView({
	currentSession,
	visible,
}: {
	currentSession: WorkspaceSession;
	visible: boolean;
}) {
	const browserView = useBrowserView({
		sessionId: currentSession.id,
		active: true,
		poppedOut: false,
		previewUrl: currentSession.previewUrl,
		previewRevision: currentSession.previewRevision,
	});
	const annotationQueue = useBrowserAnnotationQueue({
		sessionId: currentSession.id,
		navUrl: browserView.navState.url,
	});
	if (!visible) return null;
	return (
		<BrowserPanelView
			active
			annotationQueue={annotationQueue}
			browserView={browserView}
			onTogglePopOut={() => undefined}
			poppedOut={false}
			session={currentSession}
		/>
	);
}

describe("BrowserPanel", () => {
	const annotationSubmitListeners = new Set<(payload: BrowserAnnotationSubmitPayload) => void>();
	const annotationCancelListeners = new Set<(payload: BrowserAnnotationCancelPayload) => void>();
	let focusLocationListener: ((viewId: string) => void) | undefined;
	let reopenClosedTabListener: ((viewId: string) => void) | undefined;
	const pageFocusListeners = new Set<(viewId: string) => void>();
	const downloadListeners = new Set<(state: BrowserDownloadsState) => void>();

	async function openBrowserControls() {
		await userEvent.click(screen.getByRole("button", { name: "Browser controls" }));
	}

	async function openDevicePresets() {
		await openBrowserControls();
		await userEvent.click(screen.getByRole("menuitem", { name: "Device preset" }));
	}

	beforeEach(() => {
		useUiStore.setState({ globalToast: null, settingsModal: null });
		hookState.navigate.mockReset();
		hookState.goBack.mockReset();
		hookState.goForward.mockReset();
		hookState.reload.mockReset();
		hookState.stop.mockReset();
		hookState.findInPage.mockReset();
		hookState.stopFindInPage.mockReset();
		hookState.findOpenRequest = 0;
		hookState.findState = {
			viewId: "42:sess-1", tabId: "t1", query: "", activeMatchOrdinal: 0, matches: 0, finalUpdate: true,
		};
		hookState.selectTab.mockReset();
		hookState.closeTab.mockReset();
		hookState.muteTab.mockReset();
		hookState.openTab.mockReset();
		hookState.reopenClosedTab.mockReset();
		hookState.closedTabs = [];
		hookState.openDevTools.mockReset();
		hookState.closeDevTools.mockReset();
		hookState.reconnectRuntime.mockReset();
		hookState.reconnectRuntime.mockResolvedValue(undefined);
		hookState.devtoolsState = { viewId: "42:sess-1", open: false, activeTabId: "t1" };
		hookState.navState = {
			viewId: "42:sess-1",
			url: "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		};
		hookState.setAnnotationMode.mockReset();
		hookState.setAnnotationMode.mockResolvedValue(undefined);
		hookState.annotationAction.mockReset();
		hookState.annotationAction.mockResolvedValue(undefined);
		hookState.annotationMode = false;
		hookState.annotationState = { count: 0, screenshotCount: 0, hasDraft: false };
		hookState.runtimeState = { connected: true, connecting: false, rejected: false };
		postMock.mockReset();
		postMock.mockResolvedValue({ data: {} });
		annotationSubmitListeners.clear();
		annotationCancelListeners.clear();
		pageFocusListeners.clear();
		downloadListeners.clear();
		window.ao!.browser.onPageFocus = vi.fn((listener: (viewId: string) => void) => {
			pageFocusListeners.add(listener);
			return () => pageFocusListeners.delete(listener);
		});
		window.ao!.browser.onAnnotationSubmit = vi.fn((listener: (payload: BrowserAnnotationSubmitPayload) => void) => {
			annotationSubmitListeners.add(listener);
			return () => {
				annotationSubmitListeners.delete(listener);
			};
		});
		window.ao!.browser.onAnnotationCancel = vi.fn((listener: (payload: BrowserAnnotationCancelPayload) => void) => {
			annotationCancelListeners.add(listener);
			return () => {
				annotationCancelListeners.delete(listener);
			};
		});
		window.ao!.browser.reconnectRuntime = hookState.reconnectRuntime;
		window.ao!.browser.historySuggestions = vi.fn(async () => []);
		window.ao!.browser.historyFavicon = vi.fn(async () => undefined);
		window.ao!.browser.captureScreenshot = vi.fn(async () => undefined);
		window.ao!.browser.downloads.list = vi.fn(async () => ({ downloads: [] }));
		window.ao!.browser.downloads.onChanged = vi.fn((listener) => {
			downloadListeners.add(listener);
			return () => downloadListeners.delete(listener);
		});
		window.ao!.browser.selectProfile = vi.fn(async () => undefined);
		window.ao!.browserProfiles.list = vi.fn(async () => ({ profiles: [], defaultProfileId: null }));
		window.ao!.browser.notifyPanelUsed = vi.fn();
		window.ao!.browser.notifyPanelBlur = vi.fn();
		window.ao!.browser.onFocusLocation = vi.fn((listener: (viewId: string) => void) => {
			focusLocationListener = listener;
			return () => {
				if (focusLocationListener === listener) focusLocationListener = undefined;
			};
		});
		window.ao!.browser.onReopenClosedTab = vi.fn((listener: (viewId: string) => void) => {
			reopenClosedTabListener = listener;
			return () => {
				if (reopenClosedTabListener === listener) reopenClosedTabListener = undefined;
			};
		});
		hookState.previewUrl = undefined;
		hookState.profileState = { viewId: "42:sess-1", profileId: null, temporary: true };
		hookState.tabs = [{ id: "t1", url: "", title: "", active: true }];
		hookState.activeTabId = "t1";
		hookState.tabNotice = "";
		hookState.navState = {
			viewId: "42:sess-1",
			url: "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		};
	});

	it("offers Maximize only where the page has somewhere to put the browser", () => {
		const view = render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		expect(screen.getByRole("button", { name: "Maximize" })).toBeInTheDocument();
		view.rerender(<TooltipProvider><BrowserPanel active poppedOut={false} session={session} /></TooltipProvider>);
		expect(screen.getByRole("textbox", { name: /browser url/i })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Maximize" })).not.toBeInTheDocument();
	});

	it("navigates to the entered URL on submit", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const input = screen.getByRole("textbox", { name: /browser url/i });

		await userEvent.clear(input);
		await userEvent.type(input, "localhost:5173{Enter}");

		expect(hookState.navigate).toHaveBeenCalledWith("localhost:5173");
		expect(input).not.toHaveFocus();
	});

	it("toggles find-in-page, searches as text changes, and supports keyboard navigation", async () => {
		let focusFrame: FrameRequestCallback | undefined;
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			focusFrame = callback;
			return 1;
		});
		const view = render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		expect(screen.queryByRole("search")).not.toBeInTheDocument();

		hookState.findOpenRequest = 1;
		view.rerender(
			<TooltipProvider>
				<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />
			</TooltipProvider>,
		);
		const input = await screen.findByRole("textbox", { name: "Find in page" });
		act(() => focusFrame?.(0));
		expect(input).toHaveFocus();

		await userEvent.type(input, "alpha");
		expect(hookState.findInPage).toHaveBeenLastCalledWith("alpha", true, true);

		await userEvent.keyboard("{Enter}");
		expect(hookState.findInPage).toHaveBeenLastCalledWith("alpha", true, false);
		await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
		expect(hookState.findInPage).toHaveBeenLastCalledWith("alpha", false, false);

		hookState.findOpenRequest = 2;
		view.rerender(
			<TooltipProvider>
				<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />
			</TooltipProvider>,
		);
		expect(screen.queryByRole("search")).not.toBeInTheDocument();
		expect(hookState.stopFindInPage).toHaveBeenCalledWith(true);

		hookState.findOpenRequest = 3;
		view.rerender(
			<TooltipProvider>
				<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />
			</TooltipProvider>,
		);
		expect(await screen.findByRole("textbox", { name: "Find in page" })).toBeInTheDocument();
		act(() => focusFrame?.(0));
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("search")).not.toBeInTheDocument();
		expect(hookState.stopFindInPage).toHaveBeenCalledTimes(2);
	});

	it("closes desktop Find when switching to an agent tab", () => {
		const local = { id: "t1", url: "http://localhost:3000/", title: "Local", active: true };
		const agent = { id: "a1", url: "https://example.test/", title: "Agent page", active: false, remote: { tabId: "R1" } };
		hookState.tabs = [local, agent];
		hookState.findOpenRequest = 1;
		const panel = () => (
			<TooltipProvider>
				<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />
			</TooltipProvider>
		);
		const view = render(panel());
		expect(screen.getByRole("search")).toBeInTheDocument();

		hookState.activeTabId = agent.id;
		hookState.tabs = [{ ...local, active: false }, { ...agent, active: true }];
		view.rerender(panel());
		expect(screen.queryByRole("search")).not.toBeInTheDocument();

		hookState.activeTabId = local.id;
		hookState.tabs = [local, agent];
		view.rerender(panel());
		expect(screen.queryByRole("search")).not.toBeInTheDocument();
	});

	it("supports consecutive address-bar navigations after refocusing", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const input = screen.getByRole("textbox", { name: /browser url/i });

		await userEvent.clear(input);
		await userEvent.type(input, "first.example{Enter}");
		await userEvent.click(input);
		await userEvent.clear(input);
		await userEvent.type(input, "second.example{Enter}");

		expect(hookState.navigate).toHaveBeenNthCalledWith(1, "first.example");
		expect(hookState.navigate).toHaveBeenNthCalledWith(2, "second.example");
		expect(input).not.toHaveFocus();
	});

	it("shows imported history in the shared dropdown and navigates from a suggestion", async () => {
		hookState.profileState = {
			viewId: "42:sess-1",
			profileId: "11111111-1111-4111-8111-111111111111",
			temporary: false,
		};
		window.ao!.browser.historySuggestions = vi.fn(async () => [
			{ url: "https://github.com/openai", title: "OpenAI" },
			{ url: "https://gitlab.com/example", title: "GitLab" },
			{ url: "https://github.blog/example", title: "GitHub Blog" },
			{ url: "https://gist.github.com/example", title: "Gist" },
			{ url: "https://githubstatus.com", title: "Fifth result" },
		]);
		let resolveGithubFavicon: (favicon: string | undefined) => void = () => undefined;
		window.ao!.browser.historyFavicon = vi.fn(({ url }) =>
			url.startsWith("https://github.com/")
				? new Promise<string | undefined>((resolve) => {
					resolveGithubFavicon = resolve;
				})
				: Promise.resolve(undefined),
		);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const input = screen.getByRole("textbox", { name: /browser url/i });
		const addressBar = screen.getByTestId("browser-address-bar");
		expect(addressBar).not.toHaveClass("browser-panel__address-bar--editing");

		await userEvent.type(input, "g");
		expect(addressBar).toHaveClass("browser-panel__address-bar--editing");

		await waitFor(() => expect(window.ao!.browser.historySuggestions).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			query: "g",
		}), { timeout: 2_000 });
		const menu = await screen.findByRole("listbox", { name: "Address suggestions" });
		expect(menu).toHaveAttribute("data-browser-native-overlay", "true");
		expect(menu).toHaveClass("browser-panel__history-suggestions");
		expect(screen.getAllByRole("option")).toHaveLength(4);
		expect(screen.getByText("OpenAI")).toBeInTheDocument();
		expect(screen.getByText("https://github.com/openai")).toBeInTheDocument();
		expect(screen.queryByText("Fifth result")).not.toBeInTheDocument();
		expect(screen.getAllByRole("option")[0]!.querySelector("img")).not.toBeInTheDocument();
		await act(async () => resolveGithubFavicon("data:image/png;base64,github"));
		await waitFor(() => expect(menu.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,github"));
		expect(window.ao!.browser.historyFavicon).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			url: "https://github.com/openai",
		});

		await userEvent.click(screen.getAllByRole("option")[0]!);
		expect(hookState.navigate).toHaveBeenCalledWith("https://github.com/openai");
		expect(input).not.toHaveFocus();
		expect(addressBar).not.toHaveClass("browser-panel__address-bar--editing");
		expect(screen.queryByRole("listbox", { name: "Address suggestions" })).not.toBeInTheDocument();
	});

	it("supports keyboard selection in address suggestions", async () => {
		hookState.profileState = {
			viewId: "42:sess-1",
			profileId: "11111111-1111-4111-8111-111111111111",
			temporary: false,
		};
		window.ao!.browser.historySuggestions = vi.fn(async () => [
			{ url: "https://github.com/openai", title: "OpenAI" },
			{ url: "https://github.com/aoagents", title: "AO" },
		]);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const input = screen.getByRole("textbox", { name: /browser url/i });

		await userEvent.type(input, "git");
		await screen.findByRole("listbox", { name: "Address suggestions" });
		await userEvent.keyboard("{ArrowDown}{ArrowDown}{Enter}");

		expect(hookState.navigate).toHaveBeenCalledWith("https://github.com/aoagents");
	});

	it("keeps address suggestions closed when an escaped request resolves late", async () => {
		hookState.profileState = {
			viewId: "42:sess-1",
			profileId: "11111111-1111-4111-8111-111111111111",
			temporary: false,
		};
		let resolveSuggestions: (suggestions: Array<{ url: string; title?: string }>) => void = () => undefined;
		window.ao!.browser.historySuggestions = vi.fn(() => new Promise<Array<{ url: string; title?: string }>>((resolve) => {
			resolveSuggestions = resolve;
		}));
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const input = screen.getByRole("textbox", { name: /browser url/i });

		await userEvent.type(input, "git");
		await waitFor(() => expect(window.ao!.browser.historySuggestions).toHaveBeenCalledOnce());
		await userEvent.keyboard("{Escape}");
		await act(async () => resolveSuggestions([{ url: "https://github.com/openai", title: "OpenAI" }]));

		expect(screen.queryByRole("listbox", { name: "Address suggestions" })).not.toBeInTheDocument();
	});

	it("does not search imported history until the address is edited", async () => {
		hookState.profileState = {
			viewId: "42:sess-1",
			profileId: "11111111-1111-4111-8111-111111111111",
			temporary: false,
		};
		hookState.navState = { ...hookState.navState, url: "https://example.com/current" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const input = screen.getByRole("textbox", { name: /browser url/i });

		fireEvent.focus(input);
		await new Promise((resolve) => window.setTimeout(resolve, 150));
		expect(window.ao!.browser.historySuggestions).not.toHaveBeenCalled();

		await userEvent.clear(input);
		await userEvent.type(input, "exa");
		await waitFor(() =>
			expect(window.ao!.browser.historySuggestions).toHaveBeenCalledWith({
				viewId: "42:sess-1",
				query: "exa",
			}),
		);
	});

	it("marks browser UI as used and focuses the address bar for a matching shortcut request", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const input = screen.getByRole("textbox", { name: /browser url/i }) as HTMLInputElement;
		input.value = "http://localhost:5173/path";

		act(() => focusLocationListener?.("42:sess-1"));

		expect(input).toHaveFocus();
		expect(input.selectionStart).toBe(0);
		expect(input.selectionEnd).toBe(input.value.length);
		expect(window.ao!.browser.notifyPanelUsed).toHaveBeenCalledWith("42:sess-1");
	});

	it("keeps browser shortcuts targeted when the portaled address bar receives focus", () => {
		const topbarHost = document.createElement("div");
		document.body.appendChild(topbarHost);
		render(
			<BrowserPanel
				active
				onTogglePopOut={() => undefined}
				poppedOut={false}
				session={session}
				topbarHost={topbarHost}
			/>,
		);
		vi.mocked(window.ao!.browser.notifyPanelUsed).mockClear();

		fireEvent.focus(screen.getByRole("textbox", { name: /browser url/i }));

		expect(window.ao!.browser.notifyPanelUsed).toHaveBeenCalledWith("42:sess-1");
	});

	it("does not clear the browser shortcut target when focus moves into the portaled address bar", () => {
		const topbarHost = document.createElement("div");
		document.body.appendChild(topbarHost);
		render(
			<BrowserPanel
				active
				onTogglePopOut={() => undefined}
				poppedOut={false}
				session={session}
				topbarHost={topbarHost}
			/>,
		);
		const panel = screen.getByTestId("browser-panel");
		const input = screen.getByRole("textbox", { name: /browser url/i });
		vi.mocked(window.ao!.browser.notifyPanelBlur).mockClear();

		fireEvent.blur(panel, { relatedTarget: input });

		expect(window.ao!.browser.notifyPanelBlur).not.toHaveBeenCalled();
	});

	it("does not clear the browser shortcut target when focus blurs to body or leaves into native page", () => {
		render(
			<BrowserPanel
				active
				onTogglePopOut={() => undefined}
				poppedOut={false}
				session={session}
			/>,
		);
		const panel = screen.getByTestId("browser-panel");
		vi.mocked(window.ao!.browser.notifyPanelBlur).mockClear();

		fireEvent.blur(panel, { relatedTarget: document.body });
		expect(window.ao!.browser.notifyPanelBlur).not.toHaveBeenCalled();

		fireEvent.blur(panel, { relatedTarget: null });
		expect(window.ao!.browser.notifyPanelBlur).not.toHaveBeenCalled();

		const outside = document.createElement("button");
		document.body.appendChild(outside);
		fireEvent.blur(panel, { relatedTarget: outside });
		expect(window.ao!.browser.notifyPanelBlur).toHaveBeenCalledWith("42:sess-1");
		outside.remove();
	});

	it("reopens the most recently closed tab for a matching shortcut request", () => {
		hookState.closedTabs = [
			{ id: "latest", url: "http://localhost:5173/latest", title: "Latest" },
			{ id: "older", url: "http://localhost:5173/older", title: "Older" },
		];
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		act(() => reopenClosedTabListener?.("42:sess-1"));

		expect(hookState.reopenClosedTab).toHaveBeenCalledWith();
	});

	it("shows the domain only in the URL input when unfocused", () => {
		hookState.navState = {
			...hookState.navState,
			url: "https://www.google.com/search?q=agent+orchestrator#results",
		};

		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const input = screen.getByRole("textbox", { name: /browser url/i });
		expect(input).toHaveValue("google.com");
	});

	it("keeps non-HTTP URLs visible when unfocused", () => {
		hookState.navState = {
			...hookState.navState,
			url: "file:///tmp/preview/index.html",
		};

		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByRole("textbox", { name: /browser url/i })).toHaveValue(
			"file:///tmp/preview/index.html",
		);
	});

	it("reveals the full URL on focus, reverts to domain when the page takes focus", async () => {
		const url = "https://www.google.com/search?q=agent+orchestrator#results";
		hookState.navState = { ...hookState.navState, url, canGoBack: true };
		const user = userEvent.setup();
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const toolbar = screen.getByTestId("browser-toolbar");
		const input = screen.getByRole("textbox", { name: /browser url/i }) as HTMLInputElement;

		await user.click(input);

		await waitFor(() => {
			expect(input).toHaveValue(url);
			expect(input.selectionStart).toBe(0);
			expect(input.selectionEnd).toBe(url.length);
		});
		expect(within(toolbar).getByRole("button", { name: /back/i })).toHaveClass("browser-panel__navigation-btn");
		expect(within(toolbar).getByRole("button", { name: /forward/i })).toHaveClass("browser-panel__navigation-btn");
		expect(within(toolbar).getByRole("button", { name: /reload/i })).toHaveClass("browser-panel__navigation-btn");

		act(() => {
			for (const listener of pageFocusListeners) listener("42:sess-1");
		});

		expect(input).toHaveValue("google.com");
		expect(within(toolbar).getByRole("button", { name: /back/i })).toBeInTheDocument();
	});

	it("keeps the normal toolbar while maximized, with the full URL on click", async () => {
		const url = "https://www.google.com/search?q=agent+orchestrator";
		hookState.navState = { ...hookState.navState, url };
		const user = userEvent.setup();
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);
		const toolbar = screen.getByTestId("browser-toolbar");
		const input = screen.getByRole("textbox", { name: /browser url/i });

		expect(input).toHaveValue("google.com");
		await user.click(input);
		expect(input).toHaveValue(url);

		expect(toolbar).not.toHaveClass("browser-panel__toolbar--url-takeover");
		expect(within(toolbar).getByRole("button", { name: /back/i })).toBeInTheDocument();
		expect(within(toolbar).getByRole("button", { name: /reload/i })).toBeInTheDocument();
	});

	it("opens the current page in the system browser from the address bar", async () => {
		const url = "https://www.google.com/search?q=agent+orchestrator";
		hookState.navState = { ...hookState.navState, url };
		const openExternal = vi.spyOn(window.ao!.app, "openExternal").mockResolvedValue(undefined);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		fireEvent.click(screen.getByRole("button", { name: /open in system browser/i }));

		await waitFor(() => expect(openExternal).toHaveBeenCalledWith(url));
		openExternal.mockRestore();
	});

	it("copies the full current URL from the address bar and confirms it", async () => {
		const url = "https://www.google.com/search?q=agent+orchestrator";
		hookState.navState = { ...hookState.navState, url };
		const writeText = vi.spyOn(window.ao!.clipboard, "writeText").mockResolvedValue(undefined);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		// The compact address bar displays only the host, but copy must retain the
		// path and query from the underlying navigation state.
		expect(screen.getByRole("textbox", { name: /browser url/i })).toHaveValue("google.com");
		await userEvent.click(screen.getByRole("button", { name: "Copy URL" }));

		expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
		expect(screen.getByRole("button", { name: "URL copied" })).toBeInTheDocument();
		expect(useUiStore.getState().globalToast).toBeNull();
		writeText.mockRestore();
	});

	it("keeps the copy action at the trailing edge when no external action is available", () => {
		hookState.navState = { ...hookState.navState, url: "localhost:5173" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByRole("button", { name: "Copy URL" })).toHaveClass("browser-panel__url-copy--only");
		expect(screen.queryByRole("button", { name: /open in system browser/i })).not.toBeInTheDocument();
	});

	it("does not show URL actions on a blank browser tab", () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByRole("button", { name: "Copy URL" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /open in system browser/i })).not.toBeInTheDocument();
	});

	it("opens and copies a remote preview at the address a browser outside AO can load", async () => {
		const url = "https://ao-preview-0123456789abcdef0123456789abcdef.localhost:41000/dash?x=1#top";
		const external = "http://ao-preview-0123456789abcdef0123456789abcdef.localhost:5000/dash?x=1#top";
		hookState.navState = { ...hookState.navState, url };
		const externalUrl = vi.spyOn(window.ao!.remotes, "externalUrl").mockResolvedValue(external);
		const openExternal = vi.spyOn(window.ao!.app, "openExternal").mockResolvedValue(undefined);
		const writeText = vi.spyOn(window.ao!.clipboard, "writeText").mockResolvedValue(undefined);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={{ ...session, hostId: "h_workbox" }} />);

		fireEvent.click(screen.getByRole("button", { name: /open in system browser/i }));
		await waitFor(() => expect(openExternal).toHaveBeenCalledWith(external));
		await userEvent.click(screen.getByRole("button", { name: "Copy URL" }));
		expect(writeText).toHaveBeenCalledExactlyOnceWith(external);
		expect(externalUrl).toHaveBeenCalledWith("h_workbox", url);
		externalUrl.mockRestore();
		openExternal.mockRestore();
		writeText.mockRestore();
	});

	it("labels a remote session's tab that this Mac's browser serves", async () => {
		const list = vi.spyOn(window.ao!.remotes, "list").mockResolvedValue([
			{ hostId: "h_workbox", label: "Build VM", url: "https://vm.example", lend: { browser: true, state: "connected" } },
		]);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={{ ...session, hostId: "h_workbox" }} />);
		expect(await screen.findByText("Runs on this Mac · used by Build VM")).toBeInTheDocument();
		list.mockRestore();
	});

	it("keeps a remote session's localhost page in the Browser and copies its address as shown", async () => {
		const url = "http://localhost:5173/app";
		hookState.navState = { ...hookState.navState, url };
		const openExternal = vi.spyOn(window.ao!.app, "openExternal").mockResolvedValue(undefined);
		const writeText = vi.spyOn(window.ao!.clipboard, "writeText").mockResolvedValue(undefined);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={{ ...session, hostId: "h_workbox" }} />);

		const open = screen.getByRole("button", { name: /open in system browser/i });
		expect(open).toHaveAttribute("aria-disabled", "true");
		fireEvent.click(open);
		await userEvent.click(screen.getByRole("button", { name: "Copy URL" }));
		expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
		expect(openExternal).not.toHaveBeenCalled();
		openExternal.mockRestore();
		writeText.mockRestore();
	});

	it.each([
		["a page on the host's own localhost", "http://localhost:3000/settings", "R1"],
		["its viewer, before the first report", "https://ao-preview-0123456789abcdef0123456789abcdef.localhost:41000/v/cdp?embed=1", ""],
	])("disables Open in System Browser on an agent tab showing %s, and says why", async (_case, url, tabId) => {
		hookState.navState = { ...hookState.navState, url };
		const agentTab = { id: "a1", url, title: "", active: true, remote: { tabId } };
		hookState.tabs = [agentTab];
		const openExternal = vi.spyOn(window.ao!.app, "openExternal").mockResolvedValue(undefined);
		const writeText = vi.spyOn(window.ao!.clipboard, "writeText").mockResolvedValue(undefined);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={{ ...session, hostId: "h_workbox" }} />);

		const open = screen.getByRole("button", { name: /open in system browser/i });
		expect(open).toHaveAttribute("aria-disabled", "true");
		fireEvent.click(open);
		fireEvent.pointerMove(open, { pointerType: "mouse" });
		await waitFor(() =>
			expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent("This page runs on the remote host"),
		);
		expect(openExternal).not.toHaveBeenCalled();
		// Copy stays: it copies the address as shown.
		await userEvent.click(screen.getByRole("button", { name: "Copy URL" }));
		expect(writeText).toHaveBeenCalledExactlyOnceWith(url);
		openExternal.mockRestore();
		writeText.mockRestore();
	});

	it("opens an agent tab's public page in the system browser", async () => {
		const url = "https://github.com/aoagents/ao";
		hookState.navState = { ...hookState.navState, url };
		const agentTab = { id: "a1", url, title: "", active: true, remote: { tabId: "R1" } };
		hookState.tabs = [agentTab];
		const openExternal = vi.spyOn(window.ao!.app, "openExternal").mockResolvedValue(undefined);
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={{ ...session, hostId: "h_workbox" }} />);

		const open = screen.getByRole("button", { name: /open in system browser/i });
		expect(open).not.toHaveAttribute("aria-disabled");
		fireEvent.click(open);
		await waitFor(() => expect(openExternal).toHaveBeenCalledWith(url));
		openExternal.mockRestore();
	});

	it("keeps secondary browser controls compact until device presets are requested", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		await openBrowserControls();
		expect(screen.getByRole("menuitem", { name: "Device preset" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: /Profile/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Open DevTools" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /iPhone SE/ })).not.toBeInTheDocument();

		await userEvent.click(screen.getByRole("menuitem", { name: "Device preset" }));
		expect(screen.getByRole("menuitem", { name: /iPhone SE/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: /iPhone SE/ }).parentElement).toHaveClass("board-scrollbar");
	});

	it("captures the active page from the controls menu and confirms the clipboard copy", async () => {
		hookState.navState = { ...hookState.navState, url: "https://example.test/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		await openBrowserControls();
		await userEvent.click(screen.getByRole("menuitem", { name: "Take a screenshot" }));

		expect(window.ao!.browser.captureScreenshot).toHaveBeenCalledWith("42:sess-1");
		await waitFor(() =>
			expect(useUiStore.getState().globalToast?.title).toBe("Screenshot copied to clipboard"),
		);
		expect(useUiStore.getState().globalToast?.placement).toBe("top-center");
	});

	it("disables screenshots until the active tab has a page", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		await openBrowserControls();
		expect(screen.getByRole("menuitem", { name: "Take a screenshot" })).toHaveAttribute("data-disabled");
	});

	it("restores the shared Downloads tooltip when its menu returns focus", async () => {
		window.ao!.browser.downloads.list = vi.fn(async () => ({
			downloads: [{
				id: "download-1",
				fileName: "report.pdf",
				receivedBytes: 100,
				totalBytes: 100,
				status: "completed" as const,
				startedAt: 1,
				updatedAt: 2,
			}],
		}));
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		// Previously retained downloads hydrate the browser controls without
		// opening the menu; only genuinely new downloads should interrupt.
		await waitFor(() => expect(window.ao!.browser.downloads.list).toHaveBeenCalled());
		const trigger = await screen.findByRole("button", { name: "Downloads" });
		expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();
		await userEvent.click(trigger);
		expect(screen.getByText("report.pdf")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByText("report.pdf")).not.toBeInTheDocument());
		expect(trigger).toHaveFocus();
		expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent("Downloads");
	});

	it("opens the downloads menu for a new download while the browser panel is active", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		await waitFor(() => expect(window.ao!.browser.downloads.list).toHaveBeenCalled());

		act(() => {
			downloadListeners.forEach((listener) =>
				listener({
					downloads: [{
						id: "download-1",
						fileName: "report.pdf",
						receivedBytes: 25,
						totalBytes: 100,
						status: "progressing",
						startedAt: 1,
						updatedAt: 2,
					}],
				}),
			);
		});

		expect(await screen.findByText("report.pdf")).toBeInTheDocument();
	});

	it("does not open the downloads menu for new downloads while the browser panel is hidden", async () => {
		render(<BrowserPanel active={false} onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		await waitFor(() => expect(window.ao!.browser.downloads.list).toHaveBeenCalled());

		act(() => {
			downloadListeners.forEach((listener) =>
				listener({
					downloads: [{
						id: "download-1",
						fileName: "report.pdf",
						receivedBytes: 25,
						totalBytes: 100,
						status: "progressing",
						startedAt: 1,
						updatedAt: 2,
					}],
				}),
			);
		});

		await waitFor(() => expect(screen.getByRole("button", { name: "Downloads" })).toBeInTheDocument());
		expect(screen.queryByText("report.pdf")).not.toBeInTheDocument();
	});

	it("keeps browser profiles inside the AO controls menu", async () => {
		window.ao!.browserProfiles.list = vi.fn(async () => ({
			profiles: [
				{
					id: "11111111-1111-4111-8111-111111111111",
					name: "Work",
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
			],
			defaultProfileId: null,
		}));
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByRole("button", { name: /Profile:/ })).not.toBeInTheDocument();
		await openBrowserControls();
	await userEvent.click(screen.getByRole("menuitem", { name: /Profile/ }));

		expect(await screen.findByRole("menuitem", { name: "Temporary" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Work" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Manage profiles" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Work" }));
		expect(window.ao!.browser.selectProfile).toHaveBeenCalledWith(
			expect.objectContaining({
				viewId: "42:sess-1",
				profileId: "11111111-1111-4111-8111-111111111111",
			}),
		);
	});

	it("confirms a reloading profile switch in an in-app dialog, not a native one", async () => {
		let confirmListener: ((request: { viewId: string; profileId: string | null }) => void) | undefined;
		window.ao!.browser.onProfileSwitchConfirm = vi.fn((listener) => {
			confirmListener = listener;
			return () => {
				if (confirmListener === listener) confirmListener = undefined;
			};
		});
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		await waitFor(() => expect(confirmListener).toBeDefined());

		// Another session's browser asked; this panel stays quiet.
		act(() => confirmListener!({ viewId: "7:other", profileId: null }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

		act(() => confirmListener!({ viewId: "42:sess-1", profileId: "11111111-1111-4111-8111-111111111111" }));
		const dialog = await screen.findByRole("dialog", { name: "Switch profile?" });
		expect(within(dialog).getByText("Switching profiles will reload the browser pages. Unsaved page state may be lost.")).toBeInTheDocument();
		expect(window.ao!.browser.selectProfile).not.toHaveBeenCalled();
		// Like the native alert's "No" default: a repeated Enter from the menu
		// must not reload away unsaved page state.
		await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());

		await userEvent.click(within(dialog).getByRole("button", { name: "Switch profile" }));
		expect(window.ao!.browser.selectProfile).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			profileId: "11111111-1111-4111-8111-111111111111",
			confirmed: true,
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
	});

	it("leaves the profile alone when the in-app switch prompt is cancelled", async () => {
		let confirmListener: ((request: { viewId: string; profileId: string | null }) => void) | undefined;
		window.ao!.browser.onProfileSwitchConfirm = vi.fn((listener) => {
			confirmListener = listener;
			return () => undefined;
		});
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		await waitFor(() => expect(confirmListener).toBeDefined());

		act(() => confirmListener!({ viewId: "42:sess-1", profileId: null }));
		const dialog = await screen.findByRole("dialog", { name: "Switch profile?" });
		await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(window.ao!.browser.selectProfile).not.toHaveBeenCalled();
	});

	it("shows a failed profile switch as an in-app error toast", async () => {
		let failedListener: ((failure: BrowserProfileSwitchFailure) => void) | undefined;
		window.ao!.browser.onProfileSwitchFailed = vi.fn((listener) => {
			failedListener = listener;
			return () => undefined;
		});
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		await waitFor(() => expect(failedListener).toBeDefined());

		act(() => failedListener!({ viewId: "7:other", message: "Not this one." }));
		expect(useUiStore.getState().globalToast).toBeNull();

		act(() => failedListener!({ viewId: "42:sess-1", message: "Profile storage is unavailable." }));
		expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Couldn't switch profile",
			body: "Profile storage is unavailable.",
			tone: "error",
		});

		// An agent took over the browser after the user confirmed: explain it in
		// the user's language rather than echoing the main process's text.
		act(() => failedListener!({ viewId: "42:sess-1", message: "An agent is using this browser.", reason: "agent-active" }));
		expect(useUiStore.getState().globalToast).toMatchObject({
			title: "Couldn't switch profile",
			body: "An agent is using this browser. Try again when its browser action finishes.",
			tone: "error",
		});
	});

	it("constrains the device frame to a named preset's width, and clears it back to fit", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const frame = screen.getByTestId("browser-device-frame").parentElement as HTMLElement;
		expect(frame.style.width).toBe("");

		await openDevicePresets();
		await userEvent.click(screen.getByRole("menuitem", { name: /iPhone SE/ }));
		expect(frame.style.width).toBe("375px");

		await openDevicePresets();
		await userEvent.click(screen.getByRole("menuitem", { name: /iPad Mini/ }));
		expect(frame.style.width).toBe("768px");

		await openDevicePresets();
		await userEvent.click(screen.getByRole("menuitem", { name: "Fit panel" }));
		expect(frame.style.width).toBe("");
	});

	it("applies a custom device-frame width typed into the dropdown, clamped to a sane range", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const frame = screen.getByTestId("browser-device-frame").parentElement as HTMLElement;

		await openDevicePresets();
		const customWidthInput = screen.getByLabelText("Custom width") as HTMLInputElement;
		await userEvent.clear(customWidthInput);
		await userEvent.type(customWidthInput, "600");
		expect(frame.style.width).toBe("600px");

		await userEvent.clear(customWidthInput);
		await userEvent.type(customWidthInput, "10");
		expect(frame.style.width).toBe("240px");
	});

	it("reaches the custom width input from the keyboard", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		await openDevicePresets();
		const item = screen.getByRole("menuitem", { name: /Custom width/ });
		item.focus();
		await userEvent.keyboard("{Enter}");
		const input = screen.getByLabelText("Custom width");
		expect(input).toHaveFocus();
		expect(screen.getAllByRole("menu")).toHaveLength(2);
	});

	// Regression: the reviewer flagged that the original 6-device list should
	// match Chrome DevTools' own "Standard" device list rather than a
	// hand-picked subset.
	it("offers Chrome DevTools' own standard device list", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		await openDevicePresets();

		for (const name of [
			"iPhone SE",
			"iPhone XR",
			"iPhone 12 Pro",
			"iPhone 14 Pro Max",
			"iPhone 15 Pro Max",
			"iPhone 16 Pro Max",
			"Pixel 7",
			"Pixel 8",
			"Pixel 9",
			"Pixel 10",
			"Samsung Galaxy S8+",
			"Samsung Galaxy S20 Ultra",
			"Samsung Galaxy A51/71",
			"iPad Mini",
			"iPad Air",
			"iPad Pro",
			"Surface Pro 7",
			"Surface Duo",
			"Galaxy Z Fold 5",
			"Asus Zenbook Fold",
			"Nest Hub Max",
		]) {
			expect(screen.getByRole("menuitem", { name: new RegExp(name.replace(/[+.]/g, "\\$&")) })).toBeInTheDocument();
		}
		// "Nest Hub" alone is a prefix of "Nest Hub Max" — assert it separately
		// with a negative lookahead so the two rows aren't ambiguous.
		expect(screen.getByRole("menuitem", { name: /Nest Hub(?! Max)/ })).toBeInTheDocument();
	});

	it("marks the device-preset dropdown as a browser overlay so it paints above the live page", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		await openDevicePresets();

		const menus = screen.getAllByRole("menu");
		expect(menus).toHaveLength(2);
		for (const menu of menus) expect(menu.getAttribute("data-browser-native-overlay")).toBe("true");
	});

	it("restores the shared tooltip when the dropdown returns focus to its trigger", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const trigger = screen.getByRole("button", { name: "Browser controls" });

		await userEvent.click(trigger);
		expect(screen.getByRole("menuitem", { name: "Device preset" })).toBeInTheDocument();
		fireEvent.pointerDown(document.body);
		await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Device preset" })).not.toBeInTheDocument());
		fireEvent.focus(trigger);

		expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent("Browser controls");
	});

	it("uses the shared AO tooltip for browser controls", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const trigger = screen.getByRole("button", { name: "Browser controls" });

		expect(trigger).toHaveAttribute("data-slot", "tooltip-trigger");
		fireEvent.focus(trigger);
		await waitFor(() => expect(document.querySelector('[data-slot="tooltip-content"]')).not.toBeNull());
		expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveAttribute("data-browser-native-overlay", "true");
		expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveAttribute("data-side", "bottom");
	});

	it("keeps the URL input editable while the browser is maximized", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);
		const input = screen.getByRole("textbox", { name: /browser url/i });

		await userEvent.clear(input);
		await userEvent.type(input, "http://localhost:4173/");

		expect(input).toHaveValue("http://localhost:4173/");
	});

	it("threads the session preview URL into the browser view (which drives navigation)", () => {
		render(
			<BrowserPanel
				active
				onTogglePopOut={() => undefined}
				poppedOut={false}
				session={{ ...session, previewUrl: "file:///tmp/preview/index.html" }}
			/>,
		);

		expect(hookState.previewUrl).toBe("file:///tmp/preview/index.html");
	});

	it("uses the active app theme for the static browser preview", () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		const ao = window.ao;
		Object.defineProperty(window, "ao", { configurable: true, value: undefined });
		try {
			render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

			const preview = screen.getByText("Demo app preview").closest(".bg-preview, .bg-background");
			expect(preview).toHaveClass("bg-background", "text-foreground");
		} finally {
			Object.defineProperty(window, "ao", { configurable: true, value: ao });
		}
	});

	it("binds navigation controls to nav state", async () => {
		hookState.navState = {
			viewId: "42:sess-1",
			url: "http://localhost:5173/",
			title: "Local app",
			canGoBack: true,
			canGoForward: false,
			isLoading: true,
		};
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		await userEvent.click(screen.getByRole("button", { name: /back/i }));
		await userEvent.click(screen.getByRole("button", { name: /stop/i }));

		expect(hookState.goBack).toHaveBeenCalled();
		expect(screen.getByRole("button", { name: /forward/i })).toBeDisabled();
		expect(hookState.stop).toHaveBeenCalled();
	});

	it("uses shared AO tooltips for toolbar controls", async () => {
		hookState.navState = {
			viewId: "42:sess-1",
			url: "http://localhost:5173/",
			title: "Local app",
			canGoBack: true,
			canGoForward: false,
			isLoading: false,
		};
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const backButton = screen.getByRole("button", { name: /back/i });
		expect(backButton.parentElement).toHaveAttribute("data-slot", "tooltip-trigger");
		fireEvent.focus(backButton.parentElement!);
		await waitFor(() => expect(document.querySelector('[data-slot="tooltip-content"]')).not.toBeNull());
	});

	it("uses shared AO tooltips while maximized", async () => {
		hookState.navState = {
			viewId: "42:sess-1",
			url: "http://localhost:5173/",
			title: "Local app",
			canGoBack: true,
			canGoForward: false,
			isLoading: false,
		};
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		const annotateButton = screen.getByRole("button", { name: /annotate page/i });
		expect(annotateButton.parentElement).toHaveAttribute("data-slot", "tooltip-trigger");
		fireEvent.focus(annotateButton);
		expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
		vi.spyOn(annotateButton, "matches").mockImplementation((selector) => selector === ":focus-visible");
		fireEvent.focus(annotateButton);
		await waitFor(() => expect(document.querySelector('[data-slot="tooltip-content"]')).not.toBeNull());
	});

	it("keeps a shared AO tooltip trigger around a disabled toolbar button", () => {
		// Disabled buttons never dispatch pointer/focus events natively, so the
		// hover listener has to live on a wrapping span around the button rather
		// than on the (potentially disabled) button itself.
		hookState.navState = {
			viewId: "42:sess-1",
			url: "http://localhost:5173/",
			title: "Local app",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		};
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const backButton = screen.getByRole("button", { name: /back/i });
		expect(backButton).toBeDisabled();
		const wrapper = backButton.parentElement;
		expect(wrapper?.tagName).toBe("SPAN");

		expect(wrapper).toHaveAttribute("data-slot", "tooltip-trigger");
	});

	it("shows browser tabs in a horizontal tab strip and selects them", async () => {
		hookState.tabs = [
			{ id: "t1", url: "http://localhost:3000/", title: "First app", active: false },
			{ id: "t2", url: "http://localhost:4173/", title: "Second app", active: true },
		];
		hookState.activeTabId = "t2";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		const firstTab = within(tabList).getByRole("tab", { name: "First app" });
		const secondTab = within(tabList).getByRole("tab", { name: "Second app" });

		expect(firstTab).toHaveAttribute("aria-selected", "false");
		expect(secondTab).toHaveAttribute("aria-selected", "true");
		// The shared tab frame: the full title as the tab's native tooltip, and
		// the ghost close button at the tab's right edge.
		expect(firstTab).toHaveAttribute("title", "First app");
		expect(firstTab.closest("[data-terminal-tab-frame]")).not.toBeNull();
		expect(firstTab.closest("[data-terminal-tab-frame]")).not.toHaveAttribute("data-active");
		expect(secondTab.closest("[data-terminal-tab-frame]")).toHaveAttribute("data-active");
		expect(tabList).toHaveAttribute("data-tab-strip");
		expect(screen.getByRole("button", { name: "Close tab First app" }).closest("[data-terminal-tab-action]")?.previousElementSibling).toBe(firstTab);
		await userEvent.click(firstTab);
		expect(hookState.selectTab).toHaveBeenCalledWith("t1");
	});

	it("moves browser tab focus and selection with arrow keys", async () => {
		hookState.tabs = [
			{ id: "t1", url: "http://localhost:3000/", title: "First app", active: true },
			{ id: "t2", url: "http://localhost:4173/", title: "Second app", active: false },
		];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		const firstTab = within(tabList).getByRole("tab", { name: "First app" });
		const secondTab = within(tabList).getByRole("tab", { name: "Second app" });
		firstTab.focus();
		await userEvent.keyboard("{ArrowRight}");

		expect(secondTab).toHaveFocus();
		expect(hookState.selectTab).toHaveBeenCalledWith("t2");
	});

	it("closes a browser tab from the horizontal tab strip", async () => {
		hookState.tabs = [
			{ id: "t1", url: "http://localhost:3000/", title: "First app", active: true },
			{ id: "t2", url: "http://localhost:4173/", title: "Second app", active: false },
		];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		await userEvent.click(within(tabList).getByRole("button", { name: "Close tab Second app" }));

		expect(hookState.closeTab).toHaveBeenCalledWith("t2");
		// Closing an inactive tab does not select it first.
		expect(hookState.selectTab).not.toHaveBeenCalled();
	});

	it("shows a mute control on an audible tab and mutes it on click", async () => {
		hookState.tabs = [{ id: "t1", url: "http://localhost:3000/", title: "Loud app", active: true, audible: true, muted: false }];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		const mute = within(tabList).getByRole("button", { name: "Mute tab" });
		expect(mute).toHaveAttribute("aria-pressed", "false");
		await userEvent.click(mute);

		expect(hookState.muteTab).toHaveBeenCalledWith("t1", true);
	});

	it("shows a pressed mute control on a muted tab and unmutes it on click", async () => {
		hookState.tabs = [{ id: "t1", url: "http://localhost:3000/", title: "Loud app", active: true, audible: true, muted: true }];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		const unmute = within(tabList).getByRole("button", { name: "Unmute tab" });
		expect(unmute).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(unmute);

		expect(hookState.muteTab).toHaveBeenCalledWith("t1", false);
	});

	it("keeps a muted control visible after the tab stops playing sound", () => {
		hookState.tabs = [{ id: "t1", url: "http://localhost:3000/", title: "Loud app", active: true, muted: true }];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		expect(screen.getByRole("button", { name: "Unmute tab" })).toBeInTheDocument();
	});

	it("truncates the title before both controls when a tab shows mute and close", () => {
		hookState.tabs = [
			{ id: "t1", url: "http://localhost:3000/", title: "Loud app with a long title", active: true, audible: true },
			{ id: "t2", url: "http://localhost:4000/", title: "Quiet app with a long title", active: false },
		];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		const [loud, quiet] = within(tabList).getAllByRole("tab");
		expect(loud).toHaveClass(tabWideActionTitleClassName);
		expect(loud).not.toHaveClass(tabFadeClassName);
		expect(quiet).toHaveClass(tabFadeClassName);
		expect(quiet).not.toHaveClass(tabWideActionTitleClassName);
	});

	it("hides the mute control on a quiet tab", () => {
		hookState.tabs = [{ id: "t1", url: "http://localhost:3000/", title: "Quiet app", active: true }];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		expect(within(tabList).queryByRole("button", { name: "Mute tab" })).not.toBeInTheDocument();
		expect(within(tabList).queryByRole("button", { name: "Unmute tab" })).not.toBeInTheDocument();
	});

	it("hides the mute control on an agent tab whose audio plays on the remote host", () => {
		hookState.tabs = [
			{ id: "t1", url: "http://localhost:3000/", title: "Agent page", active: true, audible: true, remote: { tabId: "" } },
		];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		expect(within(tabList).queryByRole("button", { name: "Mute tab" })).not.toBeInTheDocument();
	});

	it("allows closing the final browser tab", async () => {
		hookState.tabs = [{ id: "t1", url: "https://example.test/", title: "Last page", active: true }];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		await userEvent.click(screen.getByRole("button", { name: "Close tab Last page" }));
		expect(hookState.closeTab).toHaveBeenCalledWith("t1");
	});

	it.each(["", "about:blank"])("shows the close button on an empty tab (%s)", (url) => {
		hookState.tabs = [{ id: "t1", url, title: "", active: true }];
		hookState.activeTabId = "t1";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		expect(screen.getByRole("tab", { name: "New tab" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Close tab New tab" })).toBeInTheDocument();
	});

	it("shows no placeholder tab when empty and still offers the new tab button", async () => {
		hookState.tabs = [];
		hookState.activeTabId = "";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);
		expect(within(screen.getByRole("tablist", { name: "Browser tabs" })).queryAllByRole("tab")).toHaveLength(0);
		await userEvent.click(screen.getByRole("button", { name: "Open new tab" }));
		expect(hookState.openTab).toHaveBeenCalled();
	});

	it("opens a new browser tab from the horizontal tab strip", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut session={session} />);

		await userEvent.click(within(screen.getByTestId("browser-tab-bar")).getByRole("button", { name: "Open new tab" }));

		expect(hookState.openTab).toHaveBeenCalledOnce();
	});

	it("shows the tab strip without a separate tabs rail", () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByTestId("browser-tab-bar")).toBeInTheDocument();
		expect(screen.queryByTestId("browser-tabs-rail")).not.toBeInTheDocument();
	});

	it("does not render a tab-specific agent marker in the tab strip", () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		hookState.tabs = [
			{ id: "t1", url: "http://localhost:3000/", title: "First app", active: false },
			{ id: "t2", url: "http://localhost:4173/", title: "Second app", active: true },
		];
		hookState.activeTabId = "t2";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByText("Agent", { exact: true })).not.toBeInTheDocument();
	});

	it("opens DevTools from the compact browser controls menu", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:3000/" };
		const { rerender } = render(
			<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />,
		);
		const toolbarButtonCount = screen.getAllByRole("button").length;

		const controls = screen.getByRole("button", { name: "Browser controls" });
		expect(controls).not.toHaveAttribute("aria-pressed");
		await openBrowserControls();
		await userEvent.click(screen.getByRole("menuitem", { name: "Open DevTools" }));
		expect(hookState.openDevTools).toHaveBeenCalledOnce();

		hookState.devtoolsState = { viewId: "42:sess-1", open: true, activeTabId: "t1" };
		rerender(<TooltipProvider><BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} /></TooltipProvider>);
		expect(screen.getAllByRole("button")).toHaveLength(toolbarButtonCount);
		expect(controls).not.toHaveAttribute("aria-pressed");
		expect(controls).not.toHaveClass("bg-accent-strong", "text-accent-foreground");
		await openBrowserControls();
		await userEvent.click(screen.getByRole("menuitem", { name: "Close DevTools" }));
		expect(hookState.closeDevTools).toHaveBeenCalledOnce();
	});

	it("does not highlight browser controls when a saved profile is active", () => {
		hookState.profileState = {
			viewId: "42:sess-1",
			profileId: "11111111-1111-4111-8111-111111111111",
			temporary: false,
		};
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const controls = screen.getByRole("button", { name: "Browser controls" });
		expect(controls).not.toHaveAttribute("aria-pressed");
		expect(controls).not.toHaveClass("bg-accent-strong", "text-accent-foreground");
	});

	it("disables DevTools in the controls menu until the active tab has a page", async () => {
		const { rerender } = render(
			<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />,
		);
		await openBrowserControls();
		expect(screen.getByRole("menuitem", { name: "Open DevTools" })).toHaveAttribute("data-disabled");

		hookState.navState = { ...hookState.navState, url: "http://localhost:3000/" };
		rerender(<TooltipProvider><BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} /></TooltipProvider>);
		expect(screen.getByRole("menuitem", { name: "Open DevTools" })).not.toHaveAttribute("data-disabled");
	});

	it("marks blank or inactive native panels as opaque and active loaded panels as live", () => {
		const { rerender } = render(
			<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />,
		);
		expect(screen.getByTestId("browser-panel")).toHaveAttribute("data-browser-native-page", "empty");
		expect(document.documentElement).not.toHaveAttribute("data-browser-native-live");

		hookState.navState = { ...hookState.navState, url: "http://localhost:3000/" };
		rerender(<TooltipProvider><BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} /></TooltipProvider>);
		expect(screen.getByTestId("browser-panel")).toHaveAttribute("data-browser-native-page", "live");
		expect(document.documentElement).toHaveAttribute("data-browser-native-live");

		rerender(<TooltipProvider><BrowserPanel active={false} onTogglePopOut={() => undefined} poppedOut={false} session={session} /></TooltipProvider>);
		expect(screen.getByTestId("browser-panel")).toHaveAttribute("data-browser-native-page", "empty");
		expect(document.documentElement).not.toHaveAttribute("data-browser-native-live");
	});

	it("swallows a failed tab selection from the tab strip", async () => {
		hookState.tabs = [
			{ id: "t1", url: "http://localhost:3000/", title: "First app", active: true },
			{ id: "t2", url: "http://localhost:4173/", title: "Second app", active: false },
		];
		hookState.selectTab.mockRejectedValueOnce(new Error("selection failed"));
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const tabList = screen.getByRole("tablist", { name: "Browser tabs" });
		await userEvent.click(within(tabList).getByRole("tab", { name: "Second app" }));

		await waitFor(() => expect(hookState.selectTab).toHaveBeenCalledWith("t2"));
	});

	it("reopens the most recently closed tab from the controls menu", async () => {
		hookState.closedTabs = [{ id: "t3", url: "http://localhost:5173/", title: "Closed app" }];
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		await openBrowserControls();
		await userEvent.click(screen.getByRole("menuitem", { name: "Reopen closed tab" }));

		expect(hookState.reopenClosedTab).toHaveBeenCalledWith();
	});

	it("hides the reopen action when nothing has been closed", async () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		await openBrowserControls();
		expect(screen.queryByRole("menuitem", { name: "Reopen closed tab" })).not.toBeInTheDocument();
	});

	it("keeps opening and reopening tabs available with many tabs", async () => {
		hookState.tabs = Array.from({ length: 20 }, (_, i) => ({
			id: `t${i}`,
			url: `http://localhost:3000/${i}`,
			title: `Tab ${i}`,
			active: i === 0,
		}));
		hookState.closedTabs = [{ id: "closed", url: "http://localhost:5173/", title: "Closed app" }];
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByRole("button", { name: "Open new tab" })).toBeEnabled();

		await openBrowserControls();
		await userEvent.click(screen.getByRole("menuitem", { name: "Reopen closed tab" }));
		expect(hookState.reopenClosedTab).toHaveBeenCalledWith();
	});

	it("surfaces a popup-created tab notice in the toolbar", () => {
		hookState.tabNotice = "Opened new tab";
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByText("Opened new tab")).toBeInTheDocument();
	});

	it("shows empty and error states", () => {
		hookState.navState = { ...hookState.navState, error: "Connection refused" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByText("Enter a URL or click one in the terminal.")).toBeInTheDocument();
		expect(screen.getByText("Connection refused")).toBeInTheDocument();
		// A failed load is not an empty state, so it gets no drawing.
		expect(document.querySelector('[data-ruto-scene="browser"]')).toBeNull();
	});

	it("draws Ruto above the blank tab's line", () => {
		hookState.navState = { ...hookState.navState, url: "", error: undefined };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByText("Enter a URL or click one in the terminal.")).toBeInTheDocument();
		expect(document.querySelector('[data-ruto-scene="browser"]')).not.toBeNull();
	});

	it("keeps manual browsing controls enabled for terminated sessions while disabling agent-only actions", async () => {
		const terminated = { ...session, status: "terminated", isTerminated: true } as const;
		hookState.navState = { ...hookState.navState, url: "", canGoBack: false, canGoForward: false };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={terminated} />);

		expect(screen.queryByText("Session ended — browser preview unavailable.")).not.toBeInTheDocument();
		expect(screen.getByText("Enter a URL or click one in the terminal.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Reload" })).toBeEnabled();
		expect(screen.getByRole("textbox", { name: "Browser URL" })).toBeEnabled();
		for (const button of screen.getAllByRole("button", { name: "Open new tab" })) {
			expect(button).toBeEnabled();
		}
		expect(screen.getByRole("button", { name: "Annotate page" })).toBeDisabled();

		await openBrowserControls();
		expect(screen.queryByRole("menuitem", { name: /^Approvals/ })).not.toBeInTheDocument();
	});

	it.each(["terminated artifact", "exited agent", "terminated remote"])("keeps a useful browser interactive for a %s", async (kind) => {
		const previewUrl = "http://ao-preview-artifact.abc.localhost:3001/report.html";
		const owner = kind === "terminated artifact"
			? { ...session, isTerminated: true, previewUrl }
			: kind === "terminated remote"
				? { ...session, isTerminated: true, hostId: "remote", previewUrl }
				: { ...session, isTerminated: false, activity: { state: "exited" as const, lastActivityAt: "2026-06-10T00:00:00Z" } };
		hookState.navState = { ...hookState.navState, url: previewUrl, canGoBack: true, canGoForward: true };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={owner} />);
		expect(screen.queryByText("Session ended — browser preview unavailable.")).not.toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Browser URL" })).toBeEnabled();
		for (const name of ["Back", "Forward", "Reload"]) {
			expect(screen.getByRole("button", { name })).toBeEnabled();
		}
		for (const button of screen.getAllByRole("button", { name: "Open new tab" })) expect(button).toBeEnabled();
		if (kind !== "exited agent") {
			expect(screen.getByRole("button", { name: "Annotate page" })).toBeDisabled();
		}
		await userEvent.click(screen.getByRole("button", { name: "Reload" }));
		expect(hookState.reload).toHaveBeenCalled();
	});

	it("toggles pop-out mode", async () => {
		const onTogglePopOut = vi.fn();
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={onTogglePopOut} poppedOut={false} session={session} />);

		await userEvent.click(screen.getByRole("button", { name: "Maximize" }));

		expect(onTogglePopOut).toHaveBeenCalledWith(true);
	});

	it("shows a one-click return button while popped out", async () => {
		const onTogglePopOut = vi.fn();
		render(<BrowserPanel active onTogglePopOut={onTogglePopOut} poppedOut session={session} />);

		const returnButton = screen.getByRole("button", { name: "Return to panel" });
		await openBrowserControls();
		expect(screen.queryByRole("menuitem", { name: "Return to panel" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		await userEvent.click(returnButton);

		expect(onTogglePopOut).toHaveBeenCalledWith(false);
	});

	it("keeps the one-click return action out of the docked toolbar", () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByRole("button", { name: "Return to panel" })).not.toBeInTheDocument();
	});

	it("exposes the shared maximize control in the browser toolbar", () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByRole("button", { name: /focus browser workspace/i })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Maximize" })).toBeInTheDocument();
	});

	it("pops out an empty browser", async () => {
		const onTogglePopOut = vi.fn();
		render(<BrowserPanel active onTogglePopOut={onTogglePopOut} poppedOut={false} session={session} />);

		const popOut = screen.getByRole("button", { name: "Maximize" });
		expect(popOut).not.toBeDisabled();
		await userEvent.click(popOut);

		expect(onTogglePopOut.mock.calls[0]?.[0]).toBe(true);
	});

	it("enables annotation mode from the toolbar when a page is loaded", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		await userEvent.click(screen.getByRole("button", { name: /annotate/i }));

		expect(hookState.setAnnotationMode).toHaveBeenCalledWith(true);
	});

	it("does not render a global browser activity status", () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };

		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByText("Agent clicking")).not.toBeInTheDocument();
		expect(screen.queryByText("Agent using browser")).not.toBeInTheDocument();
		expect(screen.queryByTestId("browser-agent-status")).not.toBeInTheDocument();
	});

	it("renders the premium browser shell hooks in the default view", () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByTestId("browser-toolbar")).toHaveClass("browser-panel__toolbar");
		expect(screen.getByTestId("browser-viewport")).toHaveClass("browser-panel__viewport");
	});

	it("offers to reconnect when the browser runtime is disconnected", async () => {
		hookState.runtimeState = { connected: false, connecting: false, rejected: false };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByTestId("browser-runtime-alert")).toHaveTextContent("Browser runtime disconnected.");
		await userEvent.click(screen.getByRole("button", { name: "Reconnect" }));

		expect(hookState.reconnectRuntime).toHaveBeenCalledOnce();
	});

	it.each([
		{
			rejectionCode: "BROWSER_RUNTIME_TOKEN_REJECTED",
			message:
				"The Orchestrator daemon refused the browser runtime because another Orchestrator launch started it. Run `ao stop`, then reopen Orchestrator.",
		},
		{
			rejectionCode: "BROWSER_RUNTIME_PROTOCOL_MISMATCH",
			message:
				"The Orchestrator daemon refused the browser runtime because it comes from a different Orchestrator version than this app. Run `ao stop`, then reopen Orchestrator.",
		},
		// A malformed hello, a code this app doesn't know, or none: no cause is claimed.
		{ rejectionCode: "BROWSER_RUNTIME_BAD_HELLO", message: "The Orchestrator daemon refused the browser runtime. Run `ao stop`, then reopen Orchestrator." },
		{ rejectionCode: undefined, message: "The Orchestrator daemon refused the browser runtime. Run `ao stop`, then reopen Orchestrator." },
	])(
		"says why the daemon refused the runtime ($rejectionCode), without a Reconnect that can't help (#6466)",
		({ rejectionCode, message }) => {
			hookState.runtimeState = { connected: false, connecting: false, rejected: true, rejectionCode };
			render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

			const alert = screen.getByTestId("browser-runtime-alert");
			expect(alert).toHaveTextContent(message);
			expect(alert.querySelector("span")).toHaveAttribute("title", message);
			// Reconnecting resends the same token, which the daemon would refuse again.
			expect(screen.queryByRole("button", { name: "Reconnect" })).not.toBeInTheDocument();
		},
	);

	it("shows no runtime alert while a handshake is in flight", () => {
		hookState.runtimeState = { connected: false, connecting: true, rejected: false };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByTestId("browser-runtime-alert")).not.toBeInTheDocument();
	});

	it("shows no runtime alert before the first state arrives", () => {
		hookState.runtimeState = null;
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByTestId("browser-runtime-alert")).not.toBeInTheDocument();
	});

	it("does not render a globe icon in the URL input", () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.queryByTestId("browser-url-icon")).not.toBeInTheDocument();
	});
	it("disables annotation mode when no page is loaded", () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByRole("button", { name: /annotate/i })).toBeDisabled();
	});

	it("disables annotation mode on an agent tab, whose page is its viewer's picture", async () => {
		hookState.navState = { ...hookState.navState, url: "https://en.wikipedia.org/wiki/Starfish" };
		const agentTab = { id: "a1", url: "https://en.wikipedia.org/wiki/Starfish", title: "Starfish", active: true, remote: { tabId: "R1" } };
		hookState.tabs = [agentTab];
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const button = screen.getByRole("button", { name: /annotate/i });
		expect(button).toBeDisabled();
		// The tooltip says why.
		fireEvent.pointerMove(button.closest('[data-slot="tooltip-trigger"]')!, { pointerType: "mouse" });
		await waitFor(() =>
			expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveTextContent(
				"Annotate works in your tabs, not the agent's",
			),
		);
	});

	it("adds an annotation control row below the tab row while keeping tabs visible", async () => {
		hookState.navState = { ...hookState.navState, url: "https://example.test/docs" };
		hookState.annotationMode = true;
		hookState.annotationState = { count: 2, screenshotCount: 1, hasDraft: false };

		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		expect(screen.getByTestId("browser-tab-bar")).toBeInTheDocument();
		expect(screen.getByTestId("browser-toolbar")).toBeInTheDocument();
		const annotationToolbar = screen.getByTestId("browser-annotation-toolbar");
		expect(annotationToolbar.querySelector(".browser-panel__toolbar--annotation")).not.toBeNull();
		expect(screen.queryByRole("button", { name: "Exit annotation mode" })).not.toBeInTheDocument();
		expect(screen.getByText("2 annotations")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Send annotations" })).toHaveTextContent("2");
		expect(screen.getByRole("button", { name: "Send annotations" })).toHaveClass(
			"browser-panel__annotation-send",
			"button-raised",
			"[--button-color:var(--primary)]",
			"text-primary-foreground",
		);

		await userEvent.click(screen.getByRole("button", { name: "Take a screenshot" }));
		expect(hookState.annotationAction).toHaveBeenCalledWith("capture");

		await userEvent.click(screen.getByRole("button", { name: "Discard all comments" }));
		expect(hookState.annotationAction).toHaveBeenCalledWith("discard-all");
	});

	it("offers neither Send nor Discard while the agent's page and the overlay disagree on the batch", () => {
		hookState.navState = { ...hookState.navState, url: "https://example.test/docs" };
		hookState.annotationMode = true;
		hookState.annotationState = { count: 2, screenshotCount: 0, hasDraft: false, stale: true };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		expect(screen.getByRole("button", { name: "Send annotations" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Discard all comments" })).toBeDisabled();
	});

	it("renders the empty annotation placeholder text in the annotation context area", async () => {
		hookState.navState = { ...hookState.navState, url: "https://example.test/docs" };
		hookState.annotationMode = true;
		hookState.annotationState = { count: 0, screenshotCount: 0, hasDraft: false };

		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const annotationToolbar = screen.getByTestId("browser-annotation-toolbar");
		const hint = annotationToolbar.querySelector<HTMLElement>(".browser-panel__annotation-hint");
		expect(hint).not.toBeNull();
		expect(hint).toHaveTextContent("Point at something and say what to change");
		const context = annotationToolbar.querySelector<HTMLElement>(".browser-panel__annotation-context");
		expect(context).toContainElement(hint);
	});

	it("previews the original page while Enter or Space is held on the eye button", async () => {
		hookState.navState = { ...hookState.navState, url: "https://example.test/docs" };
		hookState.annotationMode = true;
		hookState.annotationState = { count: 2, screenshotCount: 0, hasDraft: false };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const eye = screen.getAllByRole("button").find((b) => /original/i.test(b.getAttribute("aria-label") ?? ""))!;
		eye.focus();
		hookState.annotationAction.mockClear();

		fireEvent.keyDown(eye, { key: "Enter" });
		fireEvent.keyDown(eye, { key: "Enter", repeat: true });
		expect(hookState.annotationAction.mock.calls).toEqual([["preview-original"]]);
		fireEvent.keyUp(eye, { key: "Enter" });
		expect(hookState.annotationAction).toHaveBeenLastCalledWith("restore-preview");
	});

	it("sends submitted annotation instructions to the session agent", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(
			<BrowserPanel
				active
				onTogglePopOut={() => undefined}
				poppedOut={false}
				session={{ ...session, status: "idle" }}
			/>,
		);

		act(() => {
			annotationSubmitListeners.forEach((listener) =>
				listener(annotationPayload("Make this button blue.", { selector: "button#save", width: 140, height: 36 })),
			);
		});

		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/send", {
			params: { path: { sessionId: "sess-1" } },
			body: {
				message: expect.stringContaining("Make this button blue."),
				userAuthored: true,
			},
		});
		const body = postMock.mock.calls[0][1].body as { message: string };
		expect(body.message).toContain("button#save");
		expect(body.message.length).toBeLessThanOrEqual(4096);
	});

	it("stages the captured snapshot and references it in the annotation message", async () => {
		postMock
			.mockResolvedValueOnce({ data: { paths: [".ao/attachments/browser-annotation.png"] } })
			.mockResolvedValueOnce({ data: {} });
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(
			<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={{ ...session, status: "idle" }} />,
		);

		act(() => {
			annotationSubmitListeners.forEach((listener) =>
				listener({
					...annotationPayload("Make this button blue."),
					snapshot: { mimeType: "image/png", data: "cG5nLWJ5dGVz" },
				}),
			);
		});

		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(postMock).toHaveBeenNthCalledWith(1, "/api/v1/sessions/{sessionId}/attachments", {
			params: { path: { sessionId: "sess-1" } },
			body: { attachments: [{ mimeType: "image/png", data: "cG5nLWJ5dGVz" }] },
		});
		const sendBody = postMock.mock.calls[1][1].body as { message: string; attachment?: unknown };
		expect(sendBody.attachment).toBeUndefined();
		expect(sendBody.message).toContain(".ao/attachments/browser-annotation.png");
	});

	it("omits the attachment field when the payload has no snapshot", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(
			<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={{ ...session, status: "idle" }} />,
		);

		act(() => {
			annotationSubmitListeners.forEach((listener) => listener(annotationPayload("Make this button blue.")));
		});

		expect(await screen.findByText("Sent")).toBeInTheDocument();
		const body = postMock.mock.calls[0][1].body as { attachment?: unknown };
		expect(body.attachment).toBeUndefined();
	});

	it("sends a follow-up annotation without waiting for an activity-state cycle", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		act(() => {
			annotationSubmitListeners.forEach((listener) => listener(annotationPayload("Make this button blue.")));
		});
		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledTimes(1);

		act(() => {
			annotationSubmitListeners.forEach((listener) => listener(annotationPayload("Make this button green.")));
		});

		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledTimes(2);
		expect((postMock.mock.calls[1][1].body as { message: string }).message).toContain("Make this button green.");
	});

	it("serializes annotations in order exactly once while status remains working", async () => {
		let resolveFirstPost: (value: unknown) => void = () => undefined;
		let resolveSecondPost: (value: unknown) => void = () => undefined;
		postMock
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveFirstPost = resolve;
				}),
			)
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveSecondPost = resolve;
				}),
			)
			.mockResolvedValueOnce({ data: {} });
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(
			<BrowserPanel
				active
				onTogglePopOut={() => undefined}
				poppedOut={false}
				session={{ ...session, status: "working" }}
			/>,
		);
		const instructions = ["Make this button blue.", "Make this heading shorter.", "Reduce the card padding."];

		act(() => {
			annotationSubmitListeners.forEach((listener) => {
				instructions.forEach((instruction) => listener(annotationPayload(instruction)));
			});
		});

		expect(postMock).toHaveBeenCalledTimes(1);
		await act(async () => {
			resolveFirstPost({ data: {} });
		});
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
		expect(postMock).toHaveBeenCalledTimes(2);
		await act(async () => {
			resolveSecondPost({ data: {} });
		});
		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledTimes(3);
		expect(
			postMock.mock.calls.map(
				(call) => (call[1].body as { message: string }).message.match(/Comment: (.+)/)?.[1],
			),
		).toEqual(instructions);
	});

	it("preserves queued annotations while the BrowserPanelView is unmounted", async () => {
		let resolvePost: (value: unknown) => void = () => undefined;
		postMock
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolvePost = resolve;
				}),
			)
			.mockResolvedValueOnce({ data: {} });
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		const { rerender } = render(<PersistentBrowserPanelView currentSession={session} visible />);

		act(() => {
			annotationSubmitListeners.forEach((listener) => {
				listener(annotationPayload("Make this button blue."));
				listener(annotationPayload("Make this heading shorter."));
			});
		});
		expect(postMock).toHaveBeenCalledTimes(1);

		rerender(<TooltipProvider><PersistentBrowserPanelView currentSession={session} visible={false} /></TooltipProvider>);
		expect(postMock).toHaveBeenCalledTimes(1);

		await act(async () => {
			resolvePost({ data: {} });
		});
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
		expect(postMock).toHaveBeenCalledTimes(2);
		expect((postMock.mock.calls[0][1].body as { message: string }).message).toContain("Make this button blue.");
		expect((postMock.mock.calls[1][1].body as { message: string }).message).toContain("Make this heading shorter.");

		rerender(<TooltipProvider><PersistentBrowserPanelView currentSession={session} visible /></TooltipProvider>);
		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect((postMock.mock.calls[1][1].body as { message: string }).message).toContain("Make this heading shorter.");
	});

	it("continues queued delivery across activity status changes", async () => {
		let resolvePost: (value: unknown) => void = () => undefined;
		postMock
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolvePost = resolve;
				}),
			)
			.mockResolvedValueOnce({ data: {} });
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		const { rerender } = render(
			<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />,
		);
		const payload = annotationPayload("Make this button yellow.");

		act(() => {
			annotationSubmitListeners.forEach((listener) => {
				listener(payload);
				listener(annotationPayload("Make this button blue."));
			});
		});
		rerender(
			<TooltipProvider>
				<BrowserPanel
					active
					onTogglePopOut={() => undefined}
					poppedOut={false}
					session={{ ...session, status: "working" }}
				/>
			</TooltipProvider>,
		);
		await act(async () => {
			resolvePost({ data: {} });
		});
		rerender(
			<TooltipProvider>
				<BrowserPanel
					active
					onTogglePopOut={() => undefined}
					poppedOut={false}
					session={{ ...session, status: "idle" }}
				/>
			</TooltipProvider>,
		);
		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledTimes(2);
	});

	it("sends submitted annotations while the session status is working", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(
			<BrowserPanel
				active
				onTogglePopOut={() => undefined}
				poppedOut={false}
				session={{ ...session, status: "working" }}
			/>,
		);

		act(() => {
			annotationSubmitListeners.forEach((listener) =>
				listener(annotationPayload("Move this card higher.", { selector: "section", tag: "section", width: 320, height: 180 })),
			);
		});

		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ viewedHost: `ao-preview-${"a".repeat(32)}.localhost`, expectedUrl: "http://localhost:5173/design?x=1" },
		{ viewedHost: `ao-preview-${"b".repeat(32)}.localhost`, expectedUrl: "(unknown)" },
	])("maps only this session's preview URL in annotation chat ($viewedHost)", async ({ viewedHost, expectedUrl }) => {
		const ownPreview = `http://ao-preview-${"a".repeat(32)}.localhost:4321/`;
		const resolvePreviewUrl = vi.spyOn(aoBridge.remotes, "resolvePreviewUrl").mockResolvedValue(expectedUrl === "(unknown)" ? "" : expectedUrl);
		const previewUrl = vi.spyOn(aoBridge.remotes, "previewUrl");
		try {
			const { result } = renderHook(() => useBrowserAnnotationQueue({
				sessionId: "sess-1", hostId: "host-1", sourcePreviewUrl: "http://localhost:5173/", navUrl: ownPreview,
			}));
			const payload = annotationPayload("Fix this.");
			payload.session.page.url = `http://${viewedHost}:4321/design?x=1`;
			act(() => result.current.enqueue(payload));
			await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
			const message = (postMock.mock.calls[0][1].body as { message: string }).message;
			expect(message).toContain(`URL: ${expectedUrl}`);
			expect(message).not.toContain(viewedHost);
			expect(resolvePreviewUrl).toHaveBeenCalledWith("host-1", "sess-1", payload.session.page.url);
			expect(previewUrl).not.toHaveBeenCalled();
		} finally {
			resolvePreviewUrl.mockRestore();
			previewUrl.mockRestore();
		}
	});

	it("clears the annotation delivery confirmation after two seconds", async () => {
		vi.useFakeTimers();
		try {
			const { result } = renderHook(() =>
				useBrowserAnnotationQueue({
					sessionId: "sess-1",
					navUrl: "http://localhost:5173/",
				}),
			);

			act(() => {
				result.current.enqueue(annotationPayload("Make this button blue."));
			});
			await act(async () => {
				await Promise.resolve();
				await Promise.resolve();
			});
			expect(result.current.status).toBe("sent");

			act(() => {
				vi.advanceTimersByTime(1_999);
			});
			expect(result.current.status).toBe("sent");

			act(() => {
				vi.advanceTimersByTime(1);
			});
			expect(result.current.status).toBe("idle");
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows annotation send errors", async () => {
		postMock.mockResolvedValue({ error: { message: "Orchestrator daemon is not ready." } });
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		act(() => {
			annotationSubmitListeners.forEach((listener) => listener({ ...annotationPayload("Make this button blue."), deliveryId: "daemon-error" }));
		});

		expect(await screen.findByText("Orchestrator daemon is not ready.")).toBeInTheDocument();
		act(() => releaseDraft("daemon-error", "discarded"));
	});

	it("keeps a failed annotation queued so the user can retry it", async () => {
		postMock
			.mockResolvedValueOnce({ error: { message: "Orchestrator daemon is not ready." } })
			.mockResolvedValueOnce({ data: {} });
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		act(() => {
			annotationSubmitListeners.forEach((listener) =>
				listener(annotationPayload("Keep my original annotation request.", { selector: "button#save" })),
			);
		});

		expect(await screen.findByText("Orchestrator daemon is not ready.")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledTimes(1);

		await userEvent.click(screen.getByRole("button", { name: /retry annotation/i }));

		expect(await screen.findByText("Sent")).toBeInTheDocument();
		expect(postMock).toHaveBeenCalledTimes(2);
		const retryBody = postMock.mock.calls[1][1].body as { message: string };
		expect(retryBody.message).toContain("Keep my original annotation request.");
		expect(retryBody.message).toContain("button#save");
	});

	it("retries a batch too long for one message without sending its first part again", async () => {
		postMock
			.mockResolvedValueOnce({ data: {} })
			.mockResolvedValueOnce({ error: { message: "Orchestrator daemon is not ready." } })
			.mockResolvedValueOnce({ data: {} });
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		const bodies = ["first", "second", "third"].map((name) => `${name} ${"word ".repeat(240)}`.trim());
		const payload = annotationPayload(bodies[0]!);
		for (const body of bodies.slice(1)) payload.session.annotations.push(...annotationPayload(body).session.annotations);

		act(() => annotationSubmitListeners.forEach((listener) => listener(payload)));
		expect(await screen.findByText("Orchestrator daemon is not ready.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /retry annotation/i }));
		expect(await screen.findByText("Sent")).toBeInTheDocument();

		const messages = postMock.mock.calls.map(([, input]) => (input.body as { message: string }).message);
		expect(messages).toHaveLength(3);
		expect(messages[2]).toBe(messages[1]);
		for (const body of bodies) expect(messages[0] + messages[1]).toContain(`Comment: ${body}`);
	});

	it("preserves an explicit annotation upload refusal", async () => {
		uploadCloudAttachment.mockReset().mockRejectedValueOnce(Object.assign(new Error("Quota exceeded"), { code: "CLOUD_ATTACHMENT_UPLOAD_FAILED" }));
		const cloud = { client: { sendSessionMessage: vi.fn() }, baseUrl: "https://cloud.test", userId: "user-1", orgId: "org-1", attachments: true };
		const { result } = renderHook(() => useBrowserAnnotationQueue({ sessionId: "sess-1", cloud, navUrl: "https://agent.example/" }));
		act(() => result.current.enqueue({ ...annotationPayload("Fix this."), deliveryId: "quota-error", snapshot: { mimeType: "image/png", data: "cG5n" } }));
		await waitFor(() => expect(result.current).toMatchObject({ status: "error", error: "Quota exceeded" }));
		act(() => releaseDraft("quota-error", "discarded"));
	});

	it("sends a Cloud session's annotations to the control plane, and only the rest again after a failure", async () => {
		const sendSessionMessage = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue({});
		uploadCloudAttachment.mockReset().mockResolvedValue({ id: "file-1", fileName: "annotation-1.png" });
		const cloud = { client: { sendSessionMessage }, baseUrl: "https://cloud.test", userId: "user-1", orgId: "org-1", attachments: true };
		const { result } = renderHook(() => useBrowserAnnotationQueue({ sessionId: "sess-1", cloud, navUrl: "https://agent.example/" }));
		const payload = { ...annotationPayload(`${"word ".repeat(1_200)}end`), snapshot: { mimeType: "image/png", data: "cG5n" } };

		act(() => result.current.enqueue(payload));
		await waitFor(() => expect(result.current).toMatchObject({ status: "error", error: "Couldn’t send annotations. Your annotations are kept. Try sending again." }));
		act(() => result.current.retryQueued());
		await waitFor(() => expect(result.current.status).toBe("sent"));

		expect(postMock).not.toHaveBeenCalled();
		expect(uploadCloudAttachment).toHaveBeenCalledTimes(1);
		expect(uploadCloudAttachment.mock.calls[0][4]).toEqual({ account: "user-1" });
		const calls = sendSessionMessage.mock.calls;
		expect(calls).toHaveLength(3);
		expect(calls[0].slice(0, 2)).toEqual(["org-1", "sess-1"]);
		expect(calls[2][2]).toEqual({ attachmentIds: ["file-1"], text: expect.stringContaining("- annotation-1.png") });
		expect(calls[2][2].text).toContain("end");
		// The retry repeats the failed message, under its key, and not the one that arrived.
		expect(calls[2]).toEqual(calls[1]);
		expect(calls[1][3].idempotencyKey).not.toBe(calls[0][3].idempotencyKey);
	});

	it("does not retry a discarded failed batch when a new one is submitted", async () => {
		postMock.mockResolvedValueOnce({ error: { message: "Away." } }).mockResolvedValue({ data: {} });
		const { result } = renderHook(() => useBrowserAnnotationQueue({ sessionId: "sess-1", navUrl: "http://localhost:5173/" }));
		act(() => result.current.enqueue({ ...annotationPayload("Discard this."), deliveryId: "discarded" }));
		await waitFor(() => expect(result.current.status).toBe("error"));
		act(() => result.current.beginPicking());
		act(() => releaseDraft("discarded", "discarded"));
		act(() => result.current.enqueue(annotationPayload("Only this.")));
		await waitFor(() => expect(result.current.status).toBe("sent"));
		expect(postMock).toHaveBeenCalledTimes(2);
		expect(postMock.mock.calls[1][1].body.message).toContain("Only this.");
	});

	it("replaces a failed batch that is submitted again", async () => {
		postMock.mockResolvedValueOnce({ error: { message: "Away." } }).mockResolvedValue({ data: {} });
		const { result } = renderHook(() => useBrowserAnnotationQueue({ sessionId: "sess-1", navUrl: "http://localhost:5173/" }));
		const payload = annotationPayload("Make it blue.");
		act(() => result.current.enqueue(payload));
		await waitFor(() => expect(result.current.status).toBe("error"));
		act(() => result.current.enqueue({ ...payload, sessionToken: "again" }));
		await waitFor(() => expect(result.current.status).toBe("sent"));
		expect(postMock).toHaveBeenCalledTimes(2);
	});

	it.each(["tab switch", "tab close", "route change", "session change", "reload", "account switch"])(
		"retries only the failed part with its original key after %s", async (change) => {
			const sendSessionMessage = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Away")).mockResolvedValue({});
			const original = { navUrl: "https://agent.example/a", sessionId: `session-${change}`, userId: "first" };
			const mount = () => renderHook(({ navUrl, sessionId, userId }) => useBrowserAnnotationQueue({
				sessionId, navUrl,
				cloud: { client: { sendSessionMessage }, baseUrl: "https://cloud.test", userId, orgId: "org-1", attachments: false },
			}), { initialProps: original });
			const payload = { ...annotationPayload(`start ${"word ".repeat(1200)}end`), deliveryId: change };
			let hook = mount();
			act(() => hook.result.current.enqueue(payload));
			await waitFor(() => expect(hook.result.current.status).toBe("error"));
			expect(sendSessionMessage).toHaveBeenCalledTimes(2);
			if (change === "route change") {
				hook.unmount();
				hook = mount();
			} else if (change === "tab switch" || change === "tab close") {
				hook.rerender({ ...original, navUrl: "https://agent.example/b" });
				if (change === "tab close") act(() => releaseDraft(change, "closed"));
			} else {
				if (change === "reload") hook.rerender({ ...original, navUrl: "" });
				else {
					hook.rerender(change === "session change" ? { ...original, sessionId: "different" } : { ...original, userId: "different" });
					expect(hook.result.current.queuedCount).toBe(0);
					act(() => hook.result.current.retryQueued());
					expect(sendSessionMessage).toHaveBeenCalledTimes(2);
				}
				hook.rerender(original);
			}
			expect(hook.result.current.status).toBe("error");
			act(() => hook.result.current.retryQueued());
			await waitFor(() => expect(hook.result.current.status).toBe("sent"));
			const calls = sendSessionMessage.mock.calls;
			expect(calls).toHaveLength(3);
			expect(calls[0][2].text).toContain("start");
			expect(calls[2][2].text).toContain("end");
			expect(calls[2]).toEqual(calls[1]);
			expect(calls[2][3]).not.toEqual(calls[0][3]);
		},
	);

	it("uses the second submission's attachment offering while the first is sending", async () => {
		let finish!: () => void;
		const sendSessionMessage = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; })).mockResolvedValue({});
		uploadCloudAttachment.mockReset().mockResolvedValue({ id: "screenshot", fileName: "capture.png" });
		const hook = renderHook(({ attachments }) => useBrowserAnnotationQueue({
			sessionId: "offering", navUrl: "https://agent.example/",
			cloud: { client: { sendSessionMessage }, baseUrl: "https://cloud.test", userId: "first", orgId: "org-1", attachments },
		}), { initialProps: { attachments: false } });
		act(() => hook.result.current.enqueue(annotationPayload("First")));
		hook.rerender({ attachments: true });
		act(() => hook.result.current.enqueue({ ...annotationPayload("Second"), snapshot: { mimeType: "image/png", data: "cG5n" } }));
		hook.rerender({ attachments: false });
		act(() => finish());
		await waitFor(() => expect(hook.result.current.status).toBe("sent"));
		expect(sendSessionMessage.mock.calls[1][2]).toMatchObject({ attachmentIds: ["screenshot"], text: expect.stringContaining("capture.png") });
	});

	it.each([
		{ url: "https://example.com/orders/42", expected: "https://example.com/orders/42" },
		{ url: `https://ao-preview-${"a".repeat(32)}.localhost:4321/second`, expected: "(unknown)" },
	])("recovers from a host disconnect while the next annotation is queued for $url", async ({ url, expected }) => {
		let finish!: () => void;
		postMock.mockImplementationOnce(() => new Promise(done => { finish = () => done({ data: {} }); }))
			.mockResolvedValue({ data: {} });
		const mount = () => renderHook(() => useBrowserAnnotationQueue({ hostId: "host-1", sessionId: "disconnect" }));
		const hook = mount();
		act(() => hook.result.current.enqueue(annotationPayload("First")));
		await waitFor(() => expect(postMock).toHaveBeenCalledOnce());
		const second = annotationPayload("Second");
		second.session.page.url = url;
		const resolve = vi.spyOn(aoBridge.remotes, "resolvePreviewUrl").mockRejectedValueOnce(new Error("Host disconnected"));
		act(() => hook.result.current.enqueue(second));
		resolve.mockRestore();
		hostClient.mockImplementationOnce(() => { throw new Error("Host disconnected"); });
		act(() => finish());
		await waitFor(() => expect(hook.result.current.status).toBe("error"));
		hook.unmount();
		const restored = mount();
		act(() => restored.result.current.retryQueued());
		await waitFor(() => expect(restored.result.current.status).toBe("sent"));
		expect(postMock).toHaveBeenCalledTimes(2);
		expect(postMock.mock.calls[0][1].body.message).toContain("First");
		const message = postMock.mock.calls[1][1].body.message;
		expect(message).toContain("Second");
		expect(message).toContain(`URL: ${expected}`);
		expect(message).not.toContain("ao-preview-");
	});

	it("resolves a queued remote preview even when preview settings change before Retry", async () => {
		const viewed = `https://ao-preview-${"a".repeat(32)}.localhost:4321/second`;
		const mapped = "http://localhost:5173/second";
		let current = mapped;
		const resolve = vi.spyOn(aoBridge.remotes, "resolvePreviewUrl").mockImplementation(async (_, __, url) => url === viewed ? current : url);
		let finish!: () => void;
		postMock.mockImplementationOnce(() => new Promise(done => { finish = () => done({ data: {} }); }))
			.mockResolvedValueOnce({ error: { message: "Away" } }).mockResolvedValue({ data: {} });
		try {
			const hook = renderHook(({ sourcePreviewUrl }) => useBrowserAnnotationQueue({
				hostId: "host-1", sessionId: "preview", sourcePreviewUrl,
			}), { initialProps: { sourcePreviewUrl: "" } });
			act(() => hook.result.current.enqueue(annotationPayload("First")));
			await waitFor(() => expect(postMock).toHaveBeenCalledOnce());
			hook.rerender({ sourcePreviewUrl: mapped });
			const next = annotationPayload("Second");
			next.session.page.url = viewed;
			act(() => hook.result.current.enqueue(next));
			current = "http://localhost:3000/second";
			act(() => finish());
			await waitFor(() => expect(hook.result.current.status).toBe("error"));
			hook.rerender({ sourcePreviewUrl: "" });
			act(() => hook.result.current.retryQueued());
			await waitFor(() => expect(hook.result.current.status).toBe("sent"));
			for (const [, request] of postMock.mock.calls.slice(1)) {
				expect(request.body.message).toContain(mapped);
				expect(request.body.message).not.toContain(viewed);
			}
		} finally {
			resolve.mockRestore();
		}
	});

	it("keeps queued work and a late failure after the originating tab and route close", async () => {
		let failPart!: (error: Error) => void;
		const sendSessionMessage = vi.fn().mockResolvedValueOnce({})
			.mockImplementationOnce(() => new Promise((_, reject) => { failPart = reject; })).mockResolvedValue({});
		const mount = () => renderHook(() => useBrowserAnnotationQueue({
			sessionId: "late-failure", navUrl: "https://agent.example/",
			cloud: { client: { sendSessionMessage }, baseUrl: "https://cloud.test", userId: "first", orgId: "org-1", attachments: false },
		}));
		const first = mount();
		act(() => first.result.current.enqueue({ ...annotationPayload(`start ${"word ".repeat(1200)}end`), deliveryId: "late" }));
		await waitFor(() => expect(sendSessionMessage).toHaveBeenCalledTimes(2));
		act(() => first.result.current.enqueue({ ...annotationPayload("Next tab"), deliveryId: "next", tabId: "other" }));
		first.unmount();
		releaseDraft("late", "closed");
		releaseDraft("next", "closed");
		failPart(new Error("Away"));
		const back = mount();
		await waitFor(() => expect(back.result.current.status).toBe("error"));
		act(() => back.result.current.retryQueued());
		await waitFor(() => expect(back.result.current.status).toBe("sent"));
		const calls = sendSessionMessage.mock.calls;
		expect(calls).toHaveLength(4);
		expect(calls[2][2].text).toContain("Next tab");
		expect(calls[3]).toEqual(calls[1]);
	});

	it("retains accepted parts and retry keys across a route unmount, scoped to the Cloud account", async () => {
		const sendSessionMessage = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Away")).mockResolvedValue({});
		const mount = (userId: string) => renderHook(() => useBrowserAnnotationQueue({
			sessionId: "sess-1", navUrl: "https://agent.example/",
			cloud: { client: { sendSessionMessage }, baseUrl: "https://cloud.test", userId, orgId: "org-1", attachments: false },
		}));
		const payload = { ...annotationPayload(`start ${"word ".repeat(1200)}end`), deliveryId: "retained" };
		const first = mount("first");
		act(() => first.result.current.enqueue(payload));
		await waitFor(() => expect(first.result.current.status).toBe("error"));
		first.unmount();
		const other = mount("other");
		act(() => other.result.current.enqueue(payload));
		await waitFor(() => expect(other.result.current.status).toBe("sent"));
		other.unmount();
		const back = mount("first");
		act(() => back.result.current.enqueue({ ...payload, sessionToken: "restored" }));
		await waitFor(() => expect(back.result.current.status).toBe("sent"));
		const calls = sendSessionMessage.mock.calls;
		expect(calls[2][2].text).toContain("start");
		expect(calls[2][3]).not.toEqual(calls[0][3]);
		expect(calls.slice(4)).toEqual([calls[1]]);
	});

	it("continues a Cloud batch that is submitted again after the panel lost its page", async () => {
		const sendSessionMessage = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Cloud is away.")).mockResolvedValue({});
		const cloud = { client: { sendSessionMessage }, baseUrl: "https://cloud.test", userId: "user-1", orgId: "org-1", attachments: false };
		const { result, rerender } = renderHook(({ navUrl }) => useBrowserAnnotationQueue({ sessionId: "sess-1", cloud, navUrl }), {
			initialProps: { navUrl: "https://agent.example/" },
		});
		const payload = annotationPayload(`${"word ".repeat(1_200)}end`);
		act(() => result.current.enqueue(payload));
		await waitFor(() => expect(result.current.status).toBe("error"));
		rerender({ navUrl: "" });
		rerender({ navUrl: "https://agent.example/" });
		act(() => result.current.enqueue({ ...payload, sessionToken: "again" }));
		await waitFor(() => expect(result.current.status).toBe("sent"));
		const calls = sendSessionMessage.mock.calls;
		expect(calls).toHaveLength(3);
		expect(calls[2]).toEqual(calls[1]);
	});

	it.each([false, true])("sends only what is new of a failed Cloud batch submitted again with another comment (queue reset: %s)", async (reset) => {
		const sendSessionMessage = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("Cloud is away.")).mockResolvedValue({});
		const cloud = { client: { sendSessionMessage }, baseUrl: "https://cloud.test", userId: "user-1", orgId: "org-1", attachments: true };
		const { result, rerender } = renderHook(({ navUrl }) => useBrowserAnnotationQueue({ sessionId: "sess-1", cloud, navUrl }), {
			initialProps: { navUrl: "https://agent.example/" },
		});
		uploadCloudAttachment.mockReset().mockResolvedValue({ id: "file-1", fileName: "annotation-1.png" });
		const words = Array.from({ length: 1_500 }, (_, index) => `w${index}`);
		const payload = { ...annotationPayload(words.join(" ")), snapshot: { mimeType: "image/png", data: "cG5n" } };
		act(() => result.current.enqueue(payload));
		await waitFor(() => expect(result.current.status).toBe("error"));
		if (reset) {
			rerender({ navUrl: "" });
			rerender({ navUrl: "https://agent.example/" });
		}
		const annotations = [...payload.session.annotations, ...annotationPayload("One more thing.").session.annotations];
		act(() => result.current.enqueue({ ...payload, sessionToken: "again", session: { ...payload.session, annotations } }));
		await waitFor(() => expect(result.current.status).toBe("sent"));

		const calls = sendSessionMessage.mock.calls;
		expect(calls[2]).toEqual(calls[1]);
		expect(uploadCloudAttachment).toHaveBeenCalledTimes(1);
		expect([calls[0], ...calls.slice(2)].flatMap((call) => call[2].attachmentIds ?? [])).toEqual(["file-1"]);
		expect(calls.at(-1)![2].text).not.toContain("Reference screenshots:");
		// Every word once and in order: the untried rest goes on where the tried message ended.
		const comments = [calls[0], ...calls.slice(2)].flatMap((call) => [...(call[2].text as string).matchAll(/^Comment: (.*)$/gm)].map(([, comment]) => comment));
		expect(comments.length).toBeGreaterThan(3);
		expect(comments.slice(0, -1).join("")).toBe(words.join(" "));
		expect(comments.at(-1)).toBe("One more thing.");
		// The interrupted parts keep their numbers to the end; the addition is a message of its own.
		const total = calls.length - 2;
		const part = (call: (typeof calls)[number]) => /^Part: (.*)$/m.exec(call[2].text)?.[1];
		expect([calls[0], ...calls.slice(2)].map(part)).toEqual([...Array.from({ length: total }, (_, index) => `${index + 1} of ${total}`), undefined]);
		expect(new Set(calls.map((call) => call[3].idempotencyKey)).size).toBe(calls.length - 1);
	});

	it("sends a Cloud session's annotations without the picture where the control plane takes no files", async () => {
		const sendSessionMessage = vi.fn().mockResolvedValue({});
		uploadCloudAttachment.mockReset();
		const cloud = { client: { sendSessionMessage }, baseUrl: "https://cloud.test", userId: "user-1", orgId: "org-1", attachments: false };
		const { result } = renderHook(() => useBrowserAnnotationQueue({ sessionId: "sess-1", cloud, navUrl: "https://agent.example/" }));
		act(() => result.current.enqueue({ ...annotationPayload("Fix this."), snapshot: { mimeType: "image/png", data: "cG5n" } }));
		await waitFor(() => expect(result.current.status).toBe("sent"));
		expect(uploadCloudAttachment).not.toHaveBeenCalled();
		expect(sendSessionMessage.mock.calls[0][2]).toEqual({ text: expect.stringContaining("Comment: Fix this.") });
	});

	it("clears picking state when the page cancels annotation mode", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		await userEvent.click(screen.getByRole("button", { name: /annotate/i }));
		expect(screen.getByText("Pick element")).toBeInTheDocument();

		act(() => {
			annotationCancelListeners.forEach((listener) => listener({ viewId: "42:sess-1", reason: "escape" }));
		});

		expect(screen.queryByText("Pick element")).not.toBeInTheDocument();
	});

	it("uses AO orange for the active annotation status dot", async () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);

		const annotateButton = screen.getByRole("button", { name: /annotate/i });
		await userEvent.click(annotateButton);

		expect(annotateButton.querySelector('span[aria-hidden="true"]')).toHaveClass("bg-status-needs-you");
	});

	it("keeps the browser viewport transparent once a native page is loaded, so overlays don't blank it", () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		expect(screen.getByTestId("browser-viewport")).not.toHaveAttribute("data-placeholder");
	});

	it("keeps an opaque background behind the empty-URL placeholder", () => {
		render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
		expect(screen.getByTestId("browser-viewport")).toHaveAttribute("data-placeholder", "true");
	});

	it("keeps an opaque background for the static preview fallback when there is no native browser bridge", () => {
		hookState.navState = { ...hookState.navState, url: "http://localhost:5173/" };
		const ao = window.ao;
		Object.defineProperty(window, "ao", { configurable: true, value: undefined });
		try {
			render(<BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />);
			expect(screen.getByTestId("browser-viewport")).toHaveAttribute("data-placeholder", "true");
		} finally {
			Object.defineProperty(window, "ao", { configurable: true, value: ao });
		}
	});

	it("rings only the tab the agent is working in, until it stops", () => {
		hookState.tabs = [
			{ id: "t1", url: "https://one.example.test/", title: "Tab One", active: true },
			{ id: "t2", url: "https://two.example.test/", title: "Tab Two", active: false },
		];
		hookState.agentBrowserActivity = { active: true, action: "run", tabId: "t2" };
		const panel = () => <BrowserPanel active onTogglePopOut={() => undefined} poppedOut={false} session={session} />;
		const { container, rerender } = render(panel());
		const ringed = () => [...container.querySelectorAll(".browser-panel__tab-agent-ring")].map((ring) => ring.closest("[data-browser-tab-id]")?.getAttribute("data-browser-tab-id"));
		expect(ringed()).toEqual(["t2"]);

		hookState.agentBrowserActivity = { active: false, action: "run", tabId: "t2" };
		rerender(<TooltipProvider>{panel()}</TooltipProvider>);
		expect(ringed()).toEqual([]);
	});
});
