import { useCallback, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Ban, BookOpen, ChevronLeft, CircleAlert, Ellipsis, GalleryHorizontal, House, Smartphone, Square } from "@/components/app-icons";
import { AndroidIcon, AppleIcon } from "./icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import type { components } from "../../api/schema";
import { apiClient, getApiBaseUrl } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { useSharedPollingOwner } from "../hooks/useSharedPollingOwner";
import { useWorkspaceSession } from "../hooks/useWorkspaceQuery";
import { playH264, playMjpeg } from "../lib/device-stream";
import { deviceHubUrl, deviceStreamRoutes, encodeButton, encodeTouch, normalizedPoint, type DeviceButton, type TouchPhase } from "../lib/device-input";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { DeviceFrame, deviceFrameKind } from "./DeviceFrame";
import { chromeForScreen, deviceChromeRoutes, type DeviceChrome } from "../lib/device-chrome";
import { encodeFold, foldPose, rawPoint, readHubMessage, screenTurn, type FoldPose, type HubMessage, type ScreenConfig, type ScreenTurn } from "../lib/device-screen";
import { useDeviceChrome } from "../hooks/useDeviceChrome";
import { DevicePairDialog } from "./DevicePairDialog";
import { AOMascot } from "./AOMascot";
import { EmptyState } from "./EmptyState";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { PanelMessage, RetryButton } from "./WorkspaceDiffView";
import { useDocumentVisible } from "../lib/document-visibility";
import { useMainViewVisible } from "../lib/main-view-visibility";

type DeviceStatus = components["schemas"]["DeviceStatusResponse"];
type DeviceLease = components["schemas"]["DeviceLease"];
type DeviceSummary = components["schemas"]["DeviceSummary"];
type DevicePlatformStatus = components["schemas"]["DevicePlatformStatus"];

const devicesQueryKey = ["devices"] as const;
// How long a screen the hub reports must hold before the frame takes it, so a
// screen the hub only passes through is never drawn. A Duo's fold does not wait:
// its hinge leads (see hubMessageRef).
const SCREEN_SETTLE_MS = 500;
// The longest a Duo's frame leads the display its hinge promised; past it, the hub's word shows.
const FOLD_LEAD_MS = 3000;
/** What decides the frame and the picture's way up: the lit display, its size and its orientation. */
const screenShape = (screen: ScreenConfig) => `${screen.screenId} ${screen.orientation} ${screen.width}x${screen.height}`;
// Under devicesQueryKey, so invalidating the status refreshes it too.
const deviceSupportQueryKey = ["devices", "support"] as const;
export const sessionDeviceQueryKey = (sessionId: string) => ["session-device", sessionId] as const;

async function fetchDeviceStatus(): Promise<DeviceStatus> {
	const { data, error } = await apiClient.GET("/api/v1/devices");
	if (error || !data) throw apiErrorException(error, "device status unavailable");
	return data;
}

/** Whether device support is on, without the device list that takes the daemon most of a second. */
async function fetchDeviceSupportOn(): Promise<boolean> {
	const { data, error } = await apiClient.GET("/api/v1/devices", { params: { query: { summary: true } } });
	if (error || !data) throw apiErrorException(error, "device status unavailable");
	return data.enabled && data.state !== "off";
}

/** The session's devices, at most one per platform: oldest first, and the most recently opened. */
type SessionDevices = { lease: DeviceLease | null; leases: DeviceLease[] };

/**
 * The session's devices with one just opened in them: in place of the lease of
 * its platform, or added, then oldest first by when each was opened, as the
 * daemon answers (a wake keeps its place; a device opened in place of another
 * is the newest). The newest is the one a viewer without a platform shows.
 */
export function withOpenedLease(held: SessionDevices | undefined, opened: DeviceLease): SessionDevices {
	const leases = held?.leases ?? [];
	const at = leases.findIndex((l) => l.device.platform === opened.device.platform);
	// A newer device of the platform, read while the open was on its way
	// (opened elsewhere), stays: this answer is the older one.
	if (at >= 0 && openedMs(leases[at]) > openedMs(opened)) return { lease: held?.lease ?? null, leases };
	const next = (at >= 0 ? leases.map((l, i) => (i === at ? opened : l)) : [...leases, opened]).sort((a, b) => openedMs(a) - openedMs(b));
	return { lease: next.at(-1) ?? null, leases: next };
}

/** When a lease was opened, in ms; one without a time counts as the oldest. */
function openedMs(lease: DeviceLease): number {
	const ms = lease.openedAt ? Date.parse(lease.openedAt) : Number.NaN;
	return Number.isNaN(ms) ? Number.MIN_SAFE_INTEGER : ms;
}

async function fetchSessionDevice(sessionId: string): Promise<SessionDevices> {
	const { data, error } = await apiClient.GET("/api/v1/sessions/{sessionId}/device", { params: { path: { sessionId } } });
	if (error || !data) throw apiErrorException(error, "device lease unavailable");
	const lease = data.lease ?? null;
	// A daemon from before two devices per session sends only the lease.
	return { lease, leases: data.leases ?? (lease ? [lease] : []) };
}

/**
 * Whether device support is on, checked rarely: nothing about a session's
 * device is worth polling while it is off. Undefined until the first answer.
 */
function useDeviceSupportOn(enabled: boolean): boolean | undefined {
	const ownsPoll = useSharedPollingOwner("devices:support", enabled);
	const support = useQuery({
		queryKey: deviceSupportQueryKey,
		queryFn: fetchDeviceSupportOn,
		enabled,
		refetchInterval: ownsPoll ? 30_000 : false,
	});
	// A failed check counts as off, as before: a dead daemon is not polled.
	return support.isError ? false : support.data;
}

const noDevices: SessionDevices = { lease: null, leases: [] };

/**
 * The session's lease, so an agent's `ao device open` shows up. Polled only
 * while device support is on: every 2 s while the Device tab is open or a
 * device is held, every 10 s otherwise, and every 30 s after a failure (each
 * failure is reported, so a dead daemon must not be hammered).
 */
export function useSessionDevice(sessionId: string, enabled: boolean, watching = false) {
	return useSessionDevicesQuery(sessionId, enabled, watching, (held) => held.lease);
}

/** Whether a held device is running: booted, and not asleep. */
export function isDeviceOn(lease: DeviceLease): boolean {
	return lease.device.booted && lease.suspended !== true;
}

/**
 * Whether any device the session holds is on, for the Device tab's badge. The
 * same poll as the tab's own, so it costs no extra requests.
 */
export function useSessionDeviceOn(sessionId: string, enabled: boolean): boolean {
	return useSessionDevicesQuery(sessionId, enabled, false, (held) => held.leases.some(isDeviceOn)).data === true;
}

/** Every device the session holds, for the Device tab's switcher. */
function useSessionDevices(sessionId: string, enabled: boolean, watching = false) {
	return useSessionDevicesQuery(sessionId, enabled, watching, (held) => held);
}

function useSessionDevicesQuery<T>(sessionId: string, enabled: boolean, watching: boolean, select: (held: SessionDevices) => T) {
	const supportOn = useDeviceSupportOn(enabled);
	return useQuery({
		queryKey: sessionDeviceQueryKey(sessionId),
		queryFn: () => fetchSessionDevice(sessionId),
		// Read alongside the support check rather than after it, so a session's
		// device shows as soon as the session does; polling stops once support
		// turns out to be off, and what was read then counts as nothing.
		enabled: enabled && supportOn !== false,
		refetchInterval: (query) => (query.state.status === "error" ? 30_000 : watching || query.state.data?.lease ? 2_000 : 10_000),
		select: (held) => select(supportOn === false ? noDevices : held),
	});
}

/**
 * The Device tab: set up the device tools, choose iOS or Android (or how to
 * install what one needs), pick a simulator or emulator, and watch and tap
 * the device the session holds. Agents open the same device
 * with `ao device open`; the lease poll picks it up.
 */
export function DevicePanel({ isActive, sessionId }: { isActive: boolean; sessionId: string }) {
	// Above the views: a device opened mid-scan (by an agent) swaps the picker
	// for the live device, and the pairing must not end with it.
	const [pairing, setPairing] = useState(false);
	return (
		<>
			<DevicePanelViews isActive={isActive} onPair={() => setPairing(true)} sessionId={sessionId} />
			{pairing ? <DevicePairDialog onClose={() => setPairing(false)} /> : null}
		</>
	);
}

function DevicePanelViews({ isActive, onPair, sessionId }: { isActive: boolean; onPair: () => void; sessionId: string }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	// On screen, not just the selected tab: a minimized or covered window, or
	// Settings over the session, neither streams nor counts as watching, so a
	// device left behind there can still go to sleep.
	const windowVisible = useDocumentVisible();
	const mainViewVisible = useMainViewVisible();
	const onScreen = isActive && windowVisible && mainViewVisible;
	const status = useQuery({
		queryKey: devicesQueryKey,
		queryFn: fetchDeviceStatus,
		enabled: isActive,
		refetchInterval: (query) => (query.state.data?.state === "installing" ? 1_000 : 5_000),
	});
	const held = useSessionDevices(sessionId, isActive, true);
	const leases = held.data?.leases ?? [];
	const newest = held.data?.lease ?? null;
	// Which of two devices the tab shows: the one the user switched to, until a
	// device is opened anew (by them or an agent), which is shown then.
	const newestKey = newest ? `${newest.device.platform}:${newest.openedAt}` : "";
	const [picked, setPicked] = useState<{ platform: DevicePlatform; newestKey: string }>();
	const shown = (picked?.newestKey === newestKey ? leases.find((l) => l.device.platform === picked.platform) : undefined) ?? newest;
	// The other platform's picker, opened from the live device's menu.
	const [adding, setAdding] = useState<DevicePlatform>();
	const [addingGuide, setAddingGuide] = useState(false);
	// Where the user is in the tab: choosing a platform, its devices, or its setup guide.
	const [view, setView] = useState<DeviceView>({ kind: "choose" });
	// Nothing can run yet, so there are no tools to install: Set up (or Retry
	// after a failed setup) walks straight to the platforms and their install
	// guides instead.
	const [exploring, setExploring] = useState(false);
	// Releasing a device goes back to that platform's list, not the chooser.
	const leasedPlatform = shown?.device.platform;
	useEffect(() => {
		if (leasedPlatform) setView({ kind: "devices", platform: leasedPlatform });
	}, [leasedPlatform]);
	// Returned, so a mutation settling on it stays pending until the refetch ends.
	const refresh = useCallback(
		() =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: devicesQueryKey }),
				queryClient.invalidateQueries({ queryKey: sessionDeviceQueryKey(sessionId) }),
			]),
		[queryClient, sessionId],
	);
	// "Check again" spins for the user's own check, not the background poll.
	const [checking, setChecking] = useState(false);
	const refetchStatus = status.refetch;
	const check = useCallback(() => {
		setChecking(true);
		void refetchStatus().finally(() => setChecking(false));
	}, [refetchStatus]);

	const setup = useMutation({
		mutationFn: async () => {
			const { error } = await apiClient.POST("/api/v1/devices/setup");
			if (error) throw apiErrorException(error);
		},
		onSettled: refresh,
	});
	// Why the last start failed, kept across retries so the info mark does not
	// blink: no room right now (NO_DEVICE_ROOM) is waited out, anything else is
	// a failure that waits for Start.
	const [startProblem, setStartProblem] = useState<{ platform: DevicePlatform; reason: string; waitForRoom: boolean }>();
	// Running, by this start or another client's: a wait for room is over, and a
	// later stop (shut down outside AO) must ask for Start, not start it again.
	const leaseBooted = leases.some((l) => l.device.platform === startProblem?.platform && l.device.booted);
	// Also when a refusal lands after the device is already up (a slow open).
	useEffect(() => {
		if (leaseBooted && startProblem) setStartProblem(undefined);
	}, [leaseBooted, startProblem]);
	const open = useMutation({
		mutationFn: async (device: DeviceSummary) => {
			const { data, error } = await apiClient.POST("/api/v1/sessions/{sessionId}/device/open", {
				params: { path: { sessionId } },
				body: { deviceId: device.id, platform: device.platform },
			});
			if (error) throw apiErrorException(error);
			return data?.lease ?? null;
		},
		onError: (error, device) => setStartProblem({ platform: device.platform, reason: error.message, waitForRoom: errorCode(error) === "NO_DEVICE_ROOM" }),
		onSuccess: (opened) => {
			setStartProblem(undefined);
			setAdding(undefined);
			// Running now: shown from the open's own answer, so the stream connects
			// without waiting for the next read, which lists every device first.
			if (opened) queryClient.setQueryData<SessionDevices>(sessionDeviceQueryKey(sessionId), (old) => withOpenedLease(old, opened));
		},
		onSettled: refresh,
	});
	const release = useMutation({
		mutationFn: async ({ platform, shutdown }: { platform: DevicePlatform; shutdown: boolean }) => {
			const { error } = await apiClient.POST("/api/v1/sessions/{sessionId}/device/close", {
				params: { path: { sessionId } },
				body: shutdown ? { platform, shutdown: true } : { platform },
			});
			if (error) throw apiErrorException(error);
		},
		// Given back: the lease is gone now, not when the next poll says so (a
		// cached sleeping lease would be woken again by the tab), and why its
		// last start failed belongs to it, not the next.
		onSuccess: (_, { platform }) => {
			queryClient.setQueryData<SessionDevices>(sessionDeviceQueryKey(sessionId), (old) => {
				const left = (old?.leases ?? []).filter((l) => l.device.platform !== platform);
				return { lease: left.at(-1) ?? null, leases: left };
			});
			setStartProblem((problem) => (problem?.platform === platform ? undefined : problem));
		},
		onSettled: refresh,
	});

	// A lease kept from before device support was switched off has no hub to
	// stream from: show how to turn support on rather than a device that never
	// loads. Until the status arrives, a held device shows straight away.
	const supportOff = status.data !== undefined && (!status.data.enabled || status.data.state === "off");
	// Adding the other platform's device: its picker, with Back to the live one.
	if (adding && shown && status.data?.state === "ready") {
		const platform = status.data.platforms.find((p) => p.platform === adding);
		if (addingGuide && platform && !platform.available) {
			return <PlatformGuide checking={checking} onBack={() => setAddingGuide(false)} onCheck={check} platform={platform} />;
		}
		return (
			<DevicePicker
				error={open.error?.message}
				onBack={() => {
					setAdding(undefined);
					setAddingGuide(false);
				}}
				onOpen={(device) => open.mutate(device)}
				onPair={onPair}
				onSetup={platform?.available === false ? () => setAddingGuide(true) : undefined}
				opening={open.isPending ? open.variables?.id : undefined}
				platform={adding}
				sessionId={sessionId}
				status={status.data}
			/>
		);
	}
	if (shown && !supportOff) {
		const live = shown;
		const platform = live.device.platform;
		const problem = startProblem?.platform === platform ? startProblem : undefined;
		// The platform the session could add a device of: runnable here and not held yet.
		const addable = status.data?.state === "ready" ? status.data.platforms.find((p) => (p.available || p.phones) && !leases.some((l) => l.device.platform === p.platform))?.platform : undefined;
		return (
			<DeviceLive
				addable={addable}
				error={release.error?.message}
				isActive={onScreen}
				lease={live}
				leases={leases}
				onAdd={setAdding}
				onRelease={(shutdown) => release.mutate({ platform, shutdown })}
				onShow={(next) => setPicked({ platform: next, newestKey })}
				onStart={() => open.mutate(live.device)}
				releasing={release.isPending}
				sessionId={sessionId}
				startError={problem?.reason}
				starting={open.isPending && open.variables?.platform === platform}
				waitingForRoom={problem?.waitForRoom === true}
			/>
		);
	}
	if (status.isPending) return <PanelMessage>{t("device.loading")}</PanelMessage>;
	if (status.isError) {
		return (
			<DeviceIntro
				action={<RetryButton onClick={() => void refresh()} />}
				error={t("device.unavailable")}
			/>
		);
	}
	const current = status.data;
	// Only adb, no emulator tools: connected phones still open.
	const canRun = current.platforms.some((platform) => platform.available || platform.phones);
	const platformOf = (key: DevicePlatform) => current.platforms.find((platform) => platform.platform === key);

	// Setting up a platform this machine lacks (Xcode, the Android SDK) is a
	// guide, whether or not the tools are installed yet.
	if (view.kind === "guide") {
		const platform = platformOf(view.platform);
		if (platform && !platform.available) {
			return <PlatformGuide checking={checking} onBack={() => setView({ kind: "choose" })} onCheck={check} platform={platform} />;
		}
	}
	if (current.state === "ready" && view.kind === "devices") {
		return (
			<DevicePicker
				error={open.error?.message}
				onBack={() => setView({ kind: "choose" })}
				onOpen={(device) => open.mutate(device)}
				onPair={onPair}
				onSetup={platformOf(view.platform)?.available === false ? () => setView({ kind: "guide", platform: view.platform }) : undefined}
				opening={open.isPending ? open.variables?.id : undefined}
				platform={view.platform}
				sessionId={sessionId}
				status={current}
			/>
		);
	}
	// With the tools in place, or nothing able to run yet (so there is nothing to
	// install the tools for), the next step is choosing a platform.
	if (current.state === "ready" || (exploring && current.state !== "installing")) {
		return (
			<PlatformChooser
				onChoose={(platform) => {
					if (!platform.available && !platform.phones) return setView({ kind: "guide", platform: platform.platform });
					setView({ kind: "devices", platform: platform.platform });
					// Ready after a guide but before the tools exist: set them up now,
					// then land on this platform's devices.
					if (current.state !== "ready") {
						setExploring(false);
						setup.mutate();
					}
				}}
				platforms={current.platforms}
			/>
		);
	}
	const installing = current.state === "installing" || setup.isPending;
	const failure = setup.error?.message ?? (current.state === "error" ? (current.error ?? t("device.setupFailed")) : undefined);
	return (
		<DeviceIntro
			action={
				<Button
					loading={installing} loadingLabel={t("device.settingUp")}
					onClick={() => (canRun ? setup.mutate() : setExploring(true))}
					size="sm"
					type="button"
					variant="secondary"
				>
					{failure ? t("files.retry") : t("device.setupTools")}
				</Button>
			}
			error={failure ? shortHomePaths(failure) : undefined}
		/>
	);
}

type DevicePlatform = DevicePlatformStatus["platform"];
type DeviceView = { kind: "choose" } | { kind: "devices"; platform: DevicePlatform } | { kind: "guide"; platform: DevicePlatform };

/** Home-directory paths in daemon messages, written the way people read them: ~/Library/… */
function shortHomePaths(text: string): string {
	return text.replace(/(^|[\s"'(])\/(?:Users|home)\/[^/\s"')]+(?=\/|[\s"').,]|$)/g, "$1~");
}

/**
 * The Device tab's own page: a header in the New project panel's type, over
 * whatever this step offers, at the top of the tab like the device list. A
 * `fill` page lets its content take the rest of the tab's height; a `center`
 * page sits in the middle of the tab.
 */
function DevicePage({
	back,
	center = false,
	children,
	description,
	fill = false,
	icon,
	title,
}: {
	back?: { label: string; onClick: () => void };
	center?: boolean;
	children: ReactNode;
	description?: ReactNode;
	fill?: boolean;
	icon?: ReactNode;
	title: ReactNode;
}) {
	return (
		<div className="board-scrollbar flex h-full flex-col overflow-y-auto">
			<div className={cn("flex w-full flex-col px-4 pt-4", fill ? "flex-1 pb-4" : center ? "m-auto max-w-sm items-center py-6 text-center" : "max-w-md pb-6")}>
				{back ? (
					<Button className="-ml-2 mb-3 self-start text-muted-foreground" onClick={back.onClick} size="sm" type="button" variant="quiet">
						<ChevronLeft aria-hidden="true" className="size-icon-sm" />
						{back.label}
					</Button>
				) : null}
				{icon ? <span aria-hidden="true" className="mb-4 flex text-muted-foreground">{icon}</span> : null}
				<h3 className="settings-dialog-title">{title}</h3>
				{description ? <p className="mt-1 text-control leading-5 text-pretty text-muted-foreground">{description}</p> : null}
				<div className={cn("mt-5", fill && "flex flex-1 flex-col")}>{children}</div>
			</div>
		</div>
	);
}

/** Before the device tools are installed: what the tab is for, and the one way in. */
function DeviceIntro({ action, error }: { action: ReactNode; error?: string }) {
	const { t } = useTranslation();
	return (
		<DevicePage center description={t("device.introBody")} icon={<Smartphone className="size-icon-display" />} title={t("device.introTitle")}>
			<div className="flex flex-col items-center gap-3">
				{error ? <p className="text-xs text-destructive [overflow-wrap:anywhere]" role="alert">{error}</p> : null}
				{action}
			</div>
		</DevicePage>
	);
}

// The daemon (backend/internal/adapters/device/local/provider.go) words the two
// reasons a platform can never run on its host this way; any other reason is
// something to install, so an unknown one reads as setup, not a dead end.
const cannotRunHere = /need macOS|does not run on/i;

function platformReady(platform: DevicePlatformStatus): "ready" | "setup" | "unavailable" {
	if (platform.available) return "ready";
	return platform.reason && cannotRunHere.test(platform.reason) ? "unavailable" : "setup";
}

const platformLook = {
	ready: { icon: null, tone: "", label: "device.statusReady" },
	setup: { icon: CircleAlert, tone: "text-status-in-review", label: "device.statusSetup" },
	unavailable: { icon: Ban, tone: "text-muted-foreground", label: "device.statusUnavailable" },
} as const;

const platformMeta = {
	ios: { icon: AppleIcon, name: "device.platformIos", hint: "device.platformIosHint" },
	android: { icon: AndroidIcon, name: "device.platformAndroid", hint: "device.platformAndroidHint" },
} as const;

/**
 * iOS and Android as two choices stacked down the tab, sharing its height,
 * each marked only when it needs setup or cannot run here.
 */
function PlatformChooser({ onChoose, platforms }: { onChoose: (platform: DevicePlatformStatus) => void; platforms: DevicePlatformStatus[] }) {
	const { t } = useTranslation();
	return (
		<DevicePage description={t("device.chooseBody")} fill title={t("device.chooseTitle")}>
			<div className="flex flex-1 flex-col gap-3">
				{platforms.map((platform) => {
					const state = platformReady(platform);
					const { icon: StateIcon, tone, label } = platformLook[state];
					const { icon: Logo, name, hint } = platformMeta[platform.platform];
					return (
						<Pressable
							aria-label={`${t(name)}, ${t(label)}`}
							className="group relative flex min-h-36 min-w-0 flex-1 flex-col items-center justify-center gap-4 rounded-lg bg-interactive-hover p-4 text-center transition-colors duration-fast hover:bg-interactive-active focus-visible:ring-2 focus-visible:ring-ring/60"
							key={platform.platform}
							onClick={() => onChoose(platform)}
						>
							{StateIcon ? <StateIcon aria-hidden="true" className={cn("absolute top-3 right-3 size-icon-md", tone)} /> : null}
							<Logo aria-hidden="true" className="size-10 text-muted-foreground transition-colors duration-fast group-hover:text-foreground" />
							<span className="min-w-0">
								<span className="block text-subtitle font-medium text-foreground">{t(name)}</span>
								<span className="mt-1 block text-pretty text-label leading-5 text-muted-foreground">{state === "ready" ? t(hint) : t(label)}</span>
							</span>
						</Pressable>
					);
				})}
			</div>
		</DevicePage>
	);
}

/**
 * What to install for a platform this machine cannot run yet, as numbered
 * steps. The steps follow the daemon's reason (provider.go): no Node, no
 * Xcode, no Android SDK, or an SDK missing pieces. A reason it does not know
 * is shown as it is.
 */
function guideSteps(platform: DevicePlatformStatus, t: TFunction): { steps: string[]; note?: string } {
	const reason = platform.reason ?? "";
	const sdk = /The Android SDK at (.+?) is missing/.exec(reason)?.[1];
	const note = sdk ? t("device.guideSdkAt", { path: shortHomePaths(sdk) }) : undefined;
	if (cannotRunHere.test(reason)) return { steps: [], note: shortHomePaths(reason) };
	if (/Node\.js/.test(reason)) return { steps: [t("device.guideNode")] };
	if (platform.platform === "ios") return { steps: [t("device.guideXcodeInstall"), t("device.guideXcodeOpen"), t("device.guideXcodeRuntime")] };
	if (/command-line tools/.test(reason)) return { steps: [t("device.guideAndroidCmdline")], note };
	if (/platform-tools or the emulator/.test(reason)) return { steps: [t("device.guideAndroidEmulator")], note };
	if (/Install the Android SDK/.test(reason)) {
		return { steps: [t("device.guideAndroidStudioInstall"), t("device.guideAndroidStudioWizard"), t("device.guideAndroidCmdline"), t("device.guideAndroidAvd")] };
	}
	return { steps: [], note: shortHomePaths(reason) };
}

function PlatformGuide({ checking, onBack, onCheck, platform }: { checking: boolean; onBack: () => void; onCheck: () => void; platform: DevicePlatformStatus }) {
	const { t } = useTranslation();
	const { name } = platformMeta[platform.platform];
	const unavailable = platformReady(platform) === "unavailable";
	const { steps, note } = guideSteps(platform, t);
	return (
		<DevicePage
			back={{ label: t("device.back"), onClick: onBack }}
			description={unavailable ? undefined : t("device.guideBody")}
			title={t(unavailable ? "device.guideUnavailableTitle" : "device.guideTitle", { platform: t(name) })}
		>
			<div className="flex flex-col items-start gap-4">
				{note ? <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{note}</p> : null}
				{steps.length > 0 ? (
					<ol className="w-full divide-y divide-border overflow-hidden rounded-md bg-settings-row text-left">
						{steps.map((step, index) => (
							<li className="flex gap-3 px-3 py-2.5" key={step}>
								<span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-interactive-active text-caption font-medium text-muted-foreground tabular-nums">{index + 1}</span>
								<span className="min-w-0 text-control leading-5 text-foreground">{step}</span>
							</li>
						))}
					</ol>
				) : null}
				{unavailable ? null : (
					<Button loading={checking} loadingLabel={t("settings.harness.health.checking")} onClick={onCheck} size="sm" type="button" variant="secondary">
						{t("device.guideCheck")}
					</Button>
				)}
			</div>
		</DevicePage>
	);
}

function DevicePicker({
	error,
	onBack,
	onOpen,
	onPair,
	onSetup,
	opening,
	platform,
	sessionId,
	status,
}: {
	error?: string;
	onBack: () => void;
	onOpen: (device: DeviceSummary) => void;
	onPair: () => void;
	/** Set when only connected phones can open here: the emulator setup guide. */
	onSetup?: () => void;
	opening?: string;
	platform: DevicePlatform;
	sessionId: string;
	status: DeviceStatus;
}) {
	const { t } = useTranslation();
	const heldBy = new Map(status.leases.map((lease) => [lease.device.id, lease.sessionId]));
	const devices = status.devices
		.filter((device) => device.platform === platform)
		.sort((a, b) => Number(b.booted) - Number(a.booted) || a.name.localeCompare(b.name));
	const phones = devices.filter((device) => device.physical);
	const virtual = devices.filter((device) => !device.physical);
	const { name } = platformMeta[platform];
	const phonesOnly = status.platforms.find((p) => p.platform === platform)?.available === false;
	const rows = (list: DeviceSummary[]) => (
		<ul className="shrink-0 divide-y divide-border overflow-hidden rounded-md bg-settings-row">
			{list.map((device) => {
				const owner = heldBy.get(device.id);
				const takenByOther = owner !== undefined && owner !== sessionId;
				const problem = phoneProblemKey(device.problem);
				return (
					<li className="flex min-h-9 items-center gap-2 px-3 py-1.5" key={device.id}>
						<div className="min-w-0 flex-1">
							<p className="w-fit max-w-full truncate text-sm text-foreground" dir="auto">{device.name}</p>
							<p aria-live="polite" className="truncate text-xs text-muted-foreground" title={problem ? t(problem) : undefined}>
								{[device.version, device.wireless ? t("device.wifi") : undefined, takenByOther ? <SessionTitle key="owner" sessionId={owner} /> : problem ? t(problem) : device.booted ? t(device.physical ? "device.statusReady" : "device.running") : undefined]
									.filter(Boolean)
									.flatMap((part, index) => (index === 0 ? [part] : [" · ", part]))}
							</p>
						</div>
						<Button
							loading={opening === device.id} loadingLabel={t("device.opening")}
							disabled={takenByOther || problem !== undefined || opening !== undefined}
							onClick={() => onOpen(device)}
							size="sm"
							type="button"
							variant="secondary"
						>
							{t("device.open")}
						</Button>
					</li>
				);
			})}
		</ul>
	);
	const drawsEmpty = devices.length === 0 && !phonesOnly && !status.error;
	// The same page header as the guide one step away: Back, the platform, a hint.
	return (
		<DevicePage back={{ label: t("device.back"), onClick: onBack }} description={t("device.pickHint")} fill title={t(name)}>
			<div className={cn("flex flex-col gap-3", drawsEmpty ? "flex-1" : null)}>
				{error ? <p className="text-xs text-destructive">{error}</p> : null}
				{/* Devices that could not be listed are not an empty machine: say why. */}
				{status.error ? <p className="text-xs text-destructive [overflow-wrap:anywhere]">{shortHomePaths(status.error)}</p> : null}
				{devices.length === 0 ? (
					status.error ? null : phonesOnly ? (
						<PanelMessage compact>{t("device.noPhones")}</PanelMessage>
					) : platform === "ios" ? (
						<EmptyState className="flex-1 justify-center py-6" scene="iosSimulators" size="panel" title={t("device.noIosDevices")} description={t("device.noIosDevicesHint")} />
					) : (
						<EmptyState
							className="flex-1 justify-center py-6"
							scene="androidDevices"
							size="panel"
							title={t("device.noAndroidDevices")}
							description={t("device.noAndroidDevicesHint")}
							actions={<Button onClick={onPair} size="sm" type="button" variant="secondary">{t("device.pairWifi")}</Button>}
						/>
					)
				) : phones.length === 0 ? (
					rows(devices)
				) : (
					<>
						<DeviceGroup label={t("device.connectedPhones")}>{rows(phones)}</DeviceGroup>
						{virtual.length > 0 ? <DeviceGroup label={t("device.emulators")}>{rows(virtual)}</DeviceGroup> : null}
					</>
				)}
				{platform === "android" && !drawsEmpty ? (
					<div>
						<Button onClick={onPair} size="sm" type="button" variant="ghost">
							{t("device.pairWifi")}
						</Button>
					</div>
				) : null}
				{onSetup ? (
					<Button className="self-start" onClick={onSetup} size="sm" type="button" variant="secondary">
						{t("device.setupEmulators")}
					</Button>
				) : null}
			</div>
		</DevicePage>
	);
}

function DeviceGroup({ children, label }: { children: ReactNode; label: string }) {
	const id = useId();
	return (
		<section aria-labelledby={id} className="flex flex-col gap-1.5">
			<h3 className="px-1 text-caption text-muted-foreground" id={id}>
				{label}
			</h3>
			{children}
		</section>
	);
}

export function phoneProblemKey(problem: DeviceSummary["problem"]) {
	switch (problem) {
		case "unauthorized":
			return "device.phoneUnauthorized" as const;
		case "offline":
			return "device.phoneOffline" as const;
		case "disconnected":
			return "device.phoneDisconnected" as const;
		case "no_permission":
			return "device.phoneNoPermission" as const;
		default:
			return undefined;
	}
}

/** "In use by <session title>", falling back to the id while the title loads. */
function SessionTitle({ sessionId }: { sessionId: string }) {
	const { t } = useTranslation();
	const title = useWorkspaceSession(sessionId).data?.title;
	return <>{t("device.inUse", { session: title || sessionId })}</>;
}

type StreamState = "connecting" | "live" | "reconnecting";

/** How often a device waiting for room on the machine asks again. */
export const ROOM_RETRY_MS = 4_000;

/** The daemon's error code behind an apiErrorException, when there is one. */
function errorCode(error: unknown): string | undefined {
	const cause = error instanceof Error ? error.cause : undefined;
	return cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
}

function DeviceLive({
	addable,
	error,
	isActive,
	lease,
	leases,
	onAdd,
	onRelease,
	onShow,
	onStart,
	releasing,
	sessionId,
	startError,
	starting,
	waitingForRoom,
}: {
	/** A platform the session holds no device of yet and this machine runs. */
	addable?: DevicePlatform;
	/** A failed release or shutdown: said beside the controls, not swallowed. */
	error?: string;
	isActive: boolean;
	lease: DeviceLease;
	/** Every device the session holds; with two, the header switches between them. */
	leases: DeviceLease[];
	onAdd: (platform: DevicePlatform) => void;
	onRelease: (shutdown: boolean) => void;
	onShow: (platform: DevicePlatform) => void;
	onStart: () => void;
	releasing: boolean;
	sessionId: string;
	/** Why the device could not start: behind an info mark. */
	startError?: string;
	starting: boolean;
	/** The last start found no room on the machine: wait and start again on its own. */
	waitingForRoom: boolean;
}) {
	const { t } = useTranslation();
	const { device } = lease;
	const platform = device.platform;
	const switching = leases.length > 1;
	// The switch's tabs control the device shown under the strip.
	const panelId = useId();
	return (
		<div className="flex h-full min-h-0 flex-col">
			{/* One short strip, so the frame keeps the height: the device's name, the
			    switcher centred when the session holds both platforms (each side
			    names its OS, so the version needs no line of its own), and one menu
			    for what an icon cannot say (giving the device back, powering it off).
			    It stays mounted across a switch, so the focused tab keeps focus. */}
			<div className={cn("grid h-10 shrink-0 items-center gap-2 border-b border-border px-3", leases.length > 1 ? "grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]" : "grid-cols-[minmax(0,1fr)_auto]")}>
				<p className="flex min-w-0 items-baseline gap-1.5 text-control leading-5" title={device.version ? `${device.name} · ${device.version}` : device.name}>
					<span className="truncate font-medium text-foreground" dir="auto">{device.name}</span>
					{device.version && leases.length < 2 ? <span className="shrink-0 text-muted-foreground">{device.version}</span> : null}
				</p>
				{leases.length > 1 ? (
					<Tabs onValueChange={(next) => onShow(next as DevicePlatform)} value={platform}>
						<TabsList aria-label={t("device.switcher")} variant="segmented">
							{(["ios", "android"] as const).flatMap((key) => {
								const held = leases.find((l) => l.device.platform === key);
								if (!held) return [];
								const { icon: Logo, name } = platformMeta[key];
								// The logo names the platform, so the label shows only its version;
								// the logo is hidden from assistive tech, so the name says both.
								const version = held.device.version?.replace(/^(iOS|Android)\s+/i, "");
								return [
									<TabsTrigger aria-controls={panelId} aria-label={version ? `${t(name)} ${version}` : t(name)} id={`${panelId}-${key}`} key={key} value={key}>
										<Logo aria-hidden="true" className="size-icon-sm" />
										{version || t(name)}
									</TabsTrigger>,
								];
							})}
						</TabsList>
					</Tabs>
				) : null}
				<div className="justify-self-end">
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button aria-label={t("device.options")} size="icon-sm" type="button" variant="ghost">
								<Ellipsis aria-hidden="true" className="size-icon-sm" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end">
							{addable ? (
								<>
									<DropdownMenuItem onSelect={() => onAdd(addable)}>{t("device.addPlatform", { platform: t(platformMeta[addable].name) })}</DropdownMenuItem>
									<DropdownMenuSeparator />
								</>
							) : null}
							<DropdownMenuItem disabled={releasing} onSelect={() => onRelease(false)}>{t("device.release")}</DropdownMenuItem>
							{/* A connected phone is its owner's to turn off. */}
							{device.physical ? null : <DropdownMenuItem disabled={releasing} onSelect={() => onRelease(true)} variant="destructive">{t("device.shutdown")}</DropdownMenuItem>}
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</div>
			{/* Keyed by platform: switching device stops the shown one's stream and
			    input socket and starts the other's from scratch. */}
			<div aria-labelledby={switching ? `${panelId}-${platform}` : undefined} className="flex min-h-0 flex-1 flex-col" id={panelId} role={switching ? "tabpanel" : undefined}>
				<DeviceScreen
					error={error}
					isActive={isActive}
					key={platform}
					lease={lease}
					onStart={onStart}
					releasing={releasing}
					sessionId={sessionId}
					startError={startError}
					starting={starting}
					waitingForRoom={waitingForRoom}
				/>
			</div>
		</div>
	);
}

/** The shown device's frame, stream, input and buttons. */
function DeviceScreen({
	error,
	isActive,
	lease,
	onStart,
	releasing,
	sessionId,
	startError,
	starting,
	waitingForRoom,
}: {
	error?: string;
	isActive: boolean;
	lease: DeviceLease;
	onStart: () => void;
	releasing: boolean;
	sessionId: string;
	startError?: string;
	starting: boolean;
	waitingForRoom: boolean;
}) {
	const { t } = useTranslation();
	const { device } = lease;
	const platform = device.platform;
	const routes = deviceStreamRoutes(getApiBaseUrl(), sessionId, platform, device.id);
	const [hasFrame, setHasFrame] = useState(false);
	// The screen's shape, from the stream, so the frame around it fits.
	const [screenAspect, setScreenAspect] = useState<number>();
	// A simulator wears Xcode's own frame for its model, the one for the display
	// it shows; anything else, or a simulator without one, the drawn frame.
	const hubUrl = deviceHubUrl(getApiBaseUrl(), sessionId);
	const chromes = useDeviceChrome(hubUrl, sessionId, device.id, platform === "ios" && device.physical !== true, lease.suspended === true);
	// Art that will not load (the hub lost Xcode's files) gives way for good.
	const [brokenArt, setBrokenArt] = useState<string>();
	// What the hub says of a simulator's screen on the input socket: the lit
	// display, which way up it is, and whether it folds. Kept per device, so a
	// switch to another never shows the last one's.
	const [hubScreen, setHubScreen] = useState<{ deviceId: string; config: ScreenConfig }>();
	const screenInfo = platform === "ios" && hubScreen?.deviceId === device.id ? hubScreen.config : undefined;
	const screenSettle = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(screenSettle.current), []);
	// A new display or way up the frame has not taken yet: its picture would show
	// sideways in the old frame, so the screen stays dark, as Simulator's does.
	const [screenChanging, setScreenChanging] = useState(false);
	// A Duo's two displays: the cover is the smaller.
	const displays = chromes?.filter((c) => c.screenId !== undefined).sort((a, b) => a.frame.width * a.frame.height - b.frame.width * b.frame.height) ?? [];
	const foldDisplays = displays.length >= 2 ? { cover: displays[0], inner: displays[displays.length - 1] } : undefined;
	// The display a Duo's hinge has just promised, drawn ahead of the hub's switch to it (about a second later).
	const [leading, setLeading] = useState<{ deviceId: string; chrome: DeviceChrome; turn: ScreenTurn }>();
	const lead = leading?.deviceId === device.id ? leading : undefined;
	const leadLimit = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(leadLimit.current), []);
	// Which way up each display last stood, so the frame a hinge promises is drawn turned as it will be.
	const displayTurns = useRef(new Map<number, ScreenTurn>());
	const chrome = chromes && brokenArt !== device.id ? (lead?.chrome ?? chromeForScreen(chromes, screenAspect, screenInfo?.screenId)) : undefined;
	// Only Xcode's frame turns with the screen; the drawn frame shows the stream as it comes.
	const turn = chrome ? (lead?.turn ?? screenTurn(screenInfo)) : 0;
	// The stream waits for the frame to be known: a change between the two
	// frames puts the screen in a new canvas, and the stream starts again in it.
	const frameLook = chromes === undefined ? undefined : chrome ? "apple" : "drawn";
	const [state, setState] = useState<StreamState>("connecting");
	const socketRef = useRef<WebSocket | null>(null);
	const screenRef = useRef<HTMLCanvasElement | null>(null);
	const pointerDown = useRef(false);
	// Connections are held only while the device is on: one opened while it is
	// off goes nowhere once it boots, so turning it on opens fresh ones.
	const watching = isActive && device.booted;
	// A device put to sleep for going unused starts again once the tab is shown.
	// One try per showing: a refused start (no room on the machine) says why and
	// waits for Start, or for the tab to be shown again.
	const asleep = lease.suspended === true;
	// What the frame shows over the screen. Ruto moves only while AO boots the
	// device or its stream connects. He waits, still, while a start is asked for
	// and while there is no room for the device (it starts on its own once there
	// is). Start appears only for a failure that will not clear by itself.
	// A held phone the daemon has no word on yet (it just started and has not
	// listed devices) is being connected to: it says a phone is unplugged once it
	// knows.
	const phoneConnecting = device.physical === true && !device.booted && !device.problem;
	const loading = lease.starting === true || phoneConnecting || (device.booted && (!hasFrame || state !== "live"));
	const waiting = !device.booted && !loading && (starting || waitingForRoom);
	const resting = !device.booted && !loading && !waiting;
	// A connected phone that cannot be used (unplugged, debugging not allowed)
	// is never started from here: it says what to do on it, and streams again by
	// itself once it can.
	const phoneProblem = device.physical ? phoneProblemKey(device.problem) : undefined;
	const startRef = useRef(onStart);
	startRef.current = onStart;
	useEffect(() => {
		// Not while the device is being given back: a start then would lease it again.
		if (!waitingForRoom || !isActive || starting || releasing || device.booted || lease.starting) return;
		const retry = setTimeout(() => startRef.current(), ROOM_RETRY_MS);
		return () => clearTimeout(retry);
	}, [device.booted, isActive, lease.starting, releasing, starting, waitingForRoom]);
	const wokeOnShow = useRef(false);
	useEffect(() => {
		if (!asleep || !isActive) {
			wokeOnShow.current = false;
			return;
		}
		// Not while the device is being given back: a start then would lease it again.
		if (starting || releasing || wokeOnShow.current) return;
		wokeOnShow.current = true;
		onStart();
	}, [asleep, isActive, onStart, releasing, starting]);

	// Frames go to a canvas as each arrives: Android's H.264 through WebCodecs,
	// iOS's MJPEG newest-part-first. Screenshots only where WebCodecs is missing.
	// Nothing loads while hidden.
	useEffect(() => {
		const canvas = screenRef.current;
		if (!watching || !canvas || !frameLook) return;
		const shown = () => {
			setHasFrame(true);
			if (canvas.width > 0 && canvas.height > 0) setScreenAspect(canvas.width / canvas.height);
		};
		const player = routes.video ? playH264(routes.video, canvas, shown) : playMjpeg(routes.frames, canvas, shown);
		if (player) {
			return () => {
				player.stop();
				setHasFrame(false);
			};
		}
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const next = () => {
			const image = new Image();
			image.crossOrigin = "anonymous";
			image.onload = image.onerror = () => {
				if (stopped) return;
				if (image.naturalWidth) {
					canvas.width = image.naturalWidth;
					canvas.height = image.naturalHeight;
					canvas.getContext("2d")?.drawImage(image, 0, 0);
					shown();
				}
				timer = setTimeout(next, 400);
			};
			image.src = `${routes.frames}${routes.frames.includes("?") ? "&" : "?"}t=${Date.now()}`;
		};
		next();
		return () => {
			stopped = true;
			if (timer) clearTimeout(timer);
			setHasFrame(false);
		};
	}, [watching, routes.frames, routes.video, frameLook]);

	// Input socket, reconnecting while the tab is open and the device is on.
	useEffect(() => {
		if (!watching) return;
		let stopped = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const connect = () => {
			const socket = new WebSocket(routes.input);
			socket.binaryType = "arraybuffer";
			socketRef.current = socket;
			socket.onopen = () => setState("live");
			// The hub's word on the screen and on fold requests (iOS only).
			if (platform === "ios") {
				socket.onmessage = (event: MessageEvent) => {
					const message = readHubMessage(event.data);
					if (message) hubMessageRef.current(message);
				};
			}
			socket.onclose = () => {
				if (stopped || socketRef.current !== socket) return;
				setFolding(undefined);
				setState("reconnecting");
				retry = setTimeout(connect, 1_500);
			};
			socket.onerror = () => socket.close();
		};
		setState("connecting");
		connect();
		return () => {
			stopped = true;
			if (retry) clearTimeout(retry);
			const socket = socketRef.current;
			socketRef.current = null;
			socket?.close();
			// A fold on its way is answered on this socket or not at all: not asked again,
			// as the simulator may have folded already.
			setFolding(undefined);
		};
	}, [watching, routes.input, platform]);

	const send = useCallback((payload: Uint8Array<ArrayBuffer> | string | null) => {
		const socket = socketRef.current;
		if (payload !== null && socket?.readyState === WebSocket.OPEN) socket.send(payload);
	}, []);
	const touch = useCallback(
		(phase: TouchPhase, event: ReactPointerEvent<HTMLCanvasElement>) => {
			const rect = screenRef.current?.getBoundingClientRect();
			if (!rect) return;
			// Where on the picture, then where on the stream's own frame when the picture is turned.
			const shown = normalizedPoint(rect, event.clientX, event.clientY);
			const point = rawPoint(turn, shown.x, shown.y);
			send(encodeTouch(platform, phase, point.x, point.y));
		},
		[platform, send, turn],
	);
	const [pressError, setPressError] = useState<string>();
	// A fold asked for and not yet answered: the hub answers each by its id.
	const [folding, setFolding] = useState<FoldPose>();
	const foldRequest = useRef(0);
	const fold = (pose: FoldPose) => {
		setPressError(undefined);
		foldRequest.current += 1;
		setFolding(pose);
		send(encodeFold(foldRequest.current, pose));
	};
	const hubMessageRef = useRef<(message: HubMessage) => void>(() => {});
	hubMessageRef.current = (message) => {
		if (message.kind === "config") {
			const next = { deviceId: device.id, config: message.config };
			clearTimeout(screenSettle.current);
			const { screenId } = message.config;
			if (screenId !== undefined) displayTurns.current.set(screenId, screenTurn(message.config));
			// A Duo's hinge leads, as in Simulator: the frame folds as soon as the hinge
			// moves, and the picture stays dark until the hub lights the display it
			// promised, about a second later, passing over any screen in between.
			const pose = foldPose(message.config);
			const promised = pose && foldDisplays ? foldDisplays[pose === "closed" ? "cover" : "inner"] : undefined;
			if (promised) {
				clearTimeout(leadLimit.current);
				setHubScreen(next);
				if (promised.screenId === screenId) {
					setLeading(undefined);
					setScreenChanging(false);
					return;
				}
				// Closed, the cover stands upright; open, the inner display as it last stood (on its side, as Simulator shows it, if never seen).
				const promisedTurn = pose === "closed" ? 0 : (displayTurns.current.get(promised.screenId ?? -1) ?? 90);
				setLeading({ deviceId: device.id, chrome: promised, turn: promisedTurn });
				setScreenChanging(true);
				leadLimit.current = setTimeout(() => {
					setLeading(undefined);
					setScreenChanging(false);
				}, FOLD_LEAD_MS);
				return;
			}
			clearTimeout(leadLimit.current);
			setLeading(undefined);
			// The first word on a device shows at once, dark no longer (a device opened
			// in place of a Duo mid-fold); later ones once they hold.
			if (!screenInfo) {
				setHubScreen(next);
				setScreenChanging(false);
				return;
			}
			setScreenChanging(screenShape(next.config) !== screenShape(screenInfo));
			screenSettle.current = setTimeout(() => {
				setHubScreen(next);
				setScreenChanging(false);
			}, SCREEN_SETTLE_MS);
			return;
		}
		if (message.requestId !== foldRequest.current) return;
		setFolding(undefined);
		if (!message.ok) setPressError(t("device.foldFailed"));
	};
	// A Duo part-way open counts as open: the button folds it.
	const unfolds = foldPose(screenInfo) === "closed";
	const press = (button: DeviceButton) => {
		const viaSocket = () => send(encodeButton(platform, button));
		setPressError(undefined);
		// The simulator's Home and app switcher buttons do nothing on a Face ID
		// iPhone; the daemon makes the home indicator swipe instead. Only its
		// "send it on the socket" answer falls back there; any other failure,
		// including a request that never got an answer (the daemon may have pressed
		// it already), is said rather than pressed a second time.
		if (platform === "ios" && (button === "recents" || button === "home")) {
			void apiClient
				.POST("/api/v1/sessions/{sessionId}/device/button", { params: { path: { sessionId } }, body: { button, platform } })
				.then(({ error }) => {
					if (!error) return;
					if (error.code === "DEVICE_BUTTON_UNSUPPORTED") viaSocket();
					else setPressError(apiErrorException(error, "The button press failed.").message);
				})
				.catch((cause: unknown) => setPressError(cause instanceof Error && cause.message ? cause.message : "The button press failed."));
			return;
		}
		viaSocket();
	};
	// The phone's own buttons, named, in its order. iOS has no Back, and its
	// app switcher is a row of cards rather than Android's square.
	const buttons: { button: DeviceButton; icon: typeof House; label: string }[] = [
		...(platform === "android" ? [{ button: "back" as const, icon: ChevronLeft, label: t("device.back") }] : []),
		{ button: "home", icon: House, label: t("device.home") },
		{ button: "recents", icon: platform === "ios" ? GalleryHorizontal : Square, label: t("device.recents") },
	];

	return (
		<>
			{/* A size container, so the device frame can be as large as fits both ways. */}
			<div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 [container-type:size]">
				{/* The frame stays whatever the device is doing: AO starting it, asleep,
				    or live. Starting and connecting show Ruto at work on the dark screen,
				    never a line of text. */}
				<DeviceFrame
					apple={chrome ? { chrome, image: deviceChromeRoutes(hubUrl).image, onBroken: () => setBrokenArt(device.id), turn } : undefined}
					kind={deviceFrameKind(platform, device.name, screenAspect)}
					screenAspect={screenAspect}
				>
					<canvas
						aria-label={t("device.screenAlt", { name: device.name })}
						className={cn("block size-full touch-none select-none", (!hasFrame || !device.booted || screenChanging) && "invisible")}
						role="img"
						onPointerCancel={(event) => {
							if (!pointerDown.current) return;
							pointerDown.current = false;
							touch("end", event);
						}}
						onPointerDown={(event) => {
							pointerDown.current = true;
							event.currentTarget.setPointerCapture(event.pointerId);
							touch("begin", event);
						}}
						onPointerMove={(event) => {
							if (pointerDown.current) touch("move", event);
						}}
						onPointerUp={(event) => {
							if (!pointerDown.current) return;
							pointerDown.current = false;
							touch("end", event);
						}}
						ref={screenRef}
					/>
					{loading || waiting || resting ? (
						<div
							aria-label={loading && (device.booted || phoneConnecting) ? t(state === "reconnecting" ? "device.reconnecting" : "device.connecting") : phoneProblem && resting ? t(phoneProblem) : t(waiting && waitingForRoom ? "device.waitingForRoom" : loading || waiting ? "device.waking" : asleep ? "device.asleepLive" : "device.offLive", { name: device.name })}
							className={cn("absolute inset-0 flex flex-col items-center justify-center gap-4", loading && hasFrame && device.booted ? "bg-black/60" : "bg-black")}
							role="status"
						>
							<AOMascot onDark className={cn("h-auto w-1/3 max-w-24", loading && "ao-startup-logo")} />
							{phoneProblem && resting ? (
								<p className="max-w-56 px-4 text-center text-sm text-muted-foreground">{t(phoneProblem)}</p>
							) : waiting || resting ? (
								<div className="flex min-h-8 items-center gap-1">
									{resting ? <Button onClick={onStart} size="sm" type="button" variant="secondary">{t("device.start")}</Button> : null}
									{startError ? (
										<Tooltip>
											<TooltipTrigger asChild>
												<Button aria-label={startError} size="icon-sm" type="button" variant="ghost">
													<CircleAlert aria-hidden="true" className="size-icon-sm text-muted-foreground" />
												</Button>
											</TooltipTrigger>
											<TooltipContent className="max-w-72">{startError}</TooltipContent>
										</Tooltip>
									) : null}
								</div>
							) : null}
						</div>
					) : null}
				</DeviceFrame>
			</div>
			<div className="flex shrink-0 flex-col items-center gap-1 px-3 pb-3">
				{pressError || error ? <p className="text-xs text-destructive" role="alert">{pressError || error}</p> : null}
				<div className="flex items-center divide-x divide-border overflow-hidden rounded-full border border-border bg-card">
					{buttons.map(({ button, icon, label }) => (
						<DeviceBarButton disabled={state !== "live"} icon={icon} key={button} label={label} onClick={() => press(button)} />
					))}
					{/* A simulator that folds (iPhone Duo): one button that folds it when open and opens it when folded. */}
					{screenInfo?.foldable ? (
						<DeviceBarButton
							disabled={state !== "live" || folding !== undefined}
							icon={unfolds ? BookOpen : Smartphone}
							label={t(unfolds ? "device.unfold" : "device.fold")}
							onClick={() => fold(unfolds ? "open" : "closed")}
						/>
					) : null}
				</div>
			</div>
		</>
	);
}

/** A button in the bar under the device: its own buttons, and a foldable's fold. */
function DeviceBarButton({ disabled, icon: Icon, label, onClick }: { disabled: boolean; icon: typeof House; label: string; onClick: () => void }) {
	return (
		<Button className="h-8 gap-1.5 rounded-none px-3" disabled={disabled} onClick={onClick} size="sm" type="button" variant="ghost">
			<Icon aria-hidden="true" className="size-icon-sm" />
			{label}
		</Button>
	);
}
