import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { aoBridge } from "../../lib/bridge";
import { cn } from "../../lib/utils";
import { parseNightlyVersion } from "../../lib/build-channel";
import { useUiStore } from "../../stores/ui-store";
import { useRequestUpdateInstall } from "../../hooks/useRequestUpdateInstall";
import { useUpdateStatus, requestUpdateDownload } from "../../hooks/useUpdateStatus";
import type { UpdateChannel, UpdateSettings, UpdateState, UpdateStatus } from "../../../main/update-settings";
import { localizedUpdateError } from "../../lib/update-error-copy";
import { Button, WorkingContent } from "../ui/button";
import { Switch } from "../ui/switch";
import { ConfirmDialog } from "../ConfirmDialog";
import { DesktopReleaseNotes } from "../DesktopReleaseNotes";
import { SettingsOptionMenu } from "./SettingsOptionMenu";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { captureRendererEvent, releaseChannelFrom, setReleaseChannelContext } from "../../lib/telemetry";

export const updateSettingsQueryKey = ["update-settings"] as const;

type PrimaryValue = UpdateChannel | "feature";

const DEFAULT_SETTINGS: UpdateSettings = { enabled: false, channel: "latest", nightlyAck: false, feature: null };
const MIN_MANUAL_CHECK_VISIBLE_MS = 1_000;
// Hard ceiling on how long a manual check may hold the button. The IPC call is
// awaited and normally settles on its own, but if it ever does not, the pending
// request id disables the Check button for the rest of the session with nothing
// on screen to explain it. Releasing the button is always safe: the main process
// serializes updater operations, so a redundant check queues rather than racing.
const MAX_MANUAL_CHECK_MS = 90_000;

let updateRequestSequence = 0;

function nextUpdateRequestId(prefix = "feature-update"): string {
	updateRequestSequence += 1;
	return `${prefix}-${updateRequestSequence}`;
}

export function UpdatesSection({ titleHidden }: { titleHidden?: boolean } = {}) {
 if(window.aoLocalReadings) return <LocalUpdates titleHidden={titleHidden}/>;
 return <StandardUpdates titleHidden={titleHidden}/>;
}

function LocalUpdates({titleHidden}:{titleHidden?:boolean}){
 const {t}=useTranslation();
 const [checking,setChecking]=useState(false);
 const [info,setInfo]=useState("");
 const version=useQuery({queryKey:["local-installed-version"],queryFn:()=>aoBridge.app.getVersion()});
 async function check(){
 setChecking(true);
 try{
 const result=await window.aoLocalReadings?.release();
 if(!result?.rows || !/^v?\d+\.\d+\.\d+$/.test(result.rows)) throw Error();
 setInfo(t("localRelease.latest",{version:result.rows}));
 }catch{setInfo(t("localRelease.failure"))}finally{setChecking(false)}
 }
 return <SettingsSection title={t("settings.updates.versionSection")} sectionId="updates" titleHidden={titleHidden} grouped groupClassName="settings-even-rows">
 <SettingsRow label={version.data ? "v"+version.data : t("settings.updates.versionSection")} description={<span role="status">{info||t("localRelease.note")}</span>}>
 <Button variant="secondary" size="sm" disabled={checking} onClick={()=>void check()}>{t(checking?"localRelease.checking":"localRelease.check")}</Button>
 </SettingsRow>
 </SettingsSection>
}

function StandardUpdates({titleHidden}:{titleHidden?:boolean}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: updateSettingsQueryKey,
		queryFn: () => aoBridge.updateSettings.get(),
		refetchInterval: 3_000,
	});

	const [form, setForm] = useState<UpdateSettings>(DEFAULT_SETTINGS);
	const formRef = useRef(form);
	formRef.current = form;
	const [showFeature, setShowFeature] = useState(false);
	const [savingField, setSavingField] = useState<"automatic" | "channel" | null>(null);
	const [pendingPin, setPendingPin] = useState<{ pr: number; title: string } | null>(null);
	const [manualCheckFailure, setManualCheckFailure] = useState<string | null>(null);
	const [manualCheckRequestId, setManualCheckRequestId] = useState<string | null>(null);
	const [channelSwitch, setChannelSwitch] = useState<{ channel: UpdateChannel; requestId: string } | null>(null);
	const channelSwitchRef = useRef<typeof channelSwitch>(null);
	channelSwitchRef.current = channelSwitch;
	const manualCheckStartedAtRef = useRef<number | null>(null);
	const manualCheckFinishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const manualCheckWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const developerMode = useUiStore((state) => state.developerMode);

	const clearManualCheckWatchdog = () => {
		if (manualCheckWatchdogRef.current === null) return;
		clearTimeout(manualCheckWatchdogRef.current);
		manualCheckWatchdogRef.current = null;
	};

	const finishManualCheck = (requestId: string, error?: unknown) => {
		if (error) setManualCheckFailure(error instanceof Error ? error.message : t("settings.updates.updateFailed"));
		clearManualCheckWatchdog();
		if (manualCheckFinishTimerRef.current !== null) clearTimeout(manualCheckFinishTimerRef.current);
		const elapsed = manualCheckStartedAtRef.current === null ? MIN_MANUAL_CHECK_VISIBLE_MS : Date.now() - manualCheckStartedAtRef.current;
		const clear = () => {
			manualCheckFinishTimerRef.current = null;
			setManualCheckRequestId((pending) => {
				if (pending !== requestId) return pending;
				manualCheckStartedAtRef.current = null;
				return null;
			});
		};
		const remaining = Math.max(0, MIN_MANUAL_CHECK_VISIBLE_MS - elapsed);
		if (remaining === 0) clear();
		else manualCheckFinishTimerRef.current = setTimeout(clear, remaining);
	};

	const startManualCheck = (requestId: string) => {
		setManualCheckFailure(null);
		clearManualCheckWatchdog();
		manualCheckStartedAtRef.current = Date.now();
		setManualCheckRequestId(requestId);
		manualCheckWatchdogRef.current = setTimeout(() => {
			manualCheckWatchdogRef.current = null;
			setManualCheckFailure(t("settings.updates.checkTimedOut"));
			setManualCheckRequestId((pending) => (pending === requestId ? null : pending));
		}, MAX_MANUAL_CHECK_MS);
	};

	const status = useUpdateStatus((next) => {
		if (next.requestId && next.requestId === manualCheckRequestId && next.state !== "checking") {
			finishManualCheck(next.requestId);
		}
		const pending = channelSwitchRef.current;
		if (pending && next.requestId === pending.requestId && ["not-available", "error", "unsupported"].includes(next.state)) {
			setChannelSwitch(null);
		}
	}, true);

	useEffect(
		() => () => {
			if (manualCheckFinishTimerRef.current !== null) clearTimeout(manualCheckFinishTimerRef.current);
			if (manualCheckWatchdogRef.current !== null) clearTimeout(manualCheckWatchdogRef.current);
		},
		[],
	);
	// Set only for the owned pin/home transition request, so unrelated hourly
	// updater events cannot auto-progress through download/install.
	const autoProgressRef = useRef<string | null>(null);
	const handledStatusRef = useRef<UpdateState | null>(null);

	useEffect(() => {
		if (query.data) setForm(query.data);
	}, [query.data]);

	useEffect(() => {
		const requestId = autoProgressRef.current;
		if (!requestId || status.requestId !== requestId) return;
		if (handledStatusRef.current === status.state) return;
		handledStatusRef.current = status.state;
		if (status.state === "available") {
			void requestUpdateDownload(requestId);
		} else if (status.state === "downloaded") {
			void aoBridge.updates.install();
			autoProgressRef.current = null;
		} else if (status.state === "error" || status.state === "unsupported" || status.state === "not-available") {
			autoProgressRef.current = null;
		}
	}, [status]);

	const save = useMutation({
		mutationFn: async (next: UpdateSettings) => {
			await aoBridge.updateSettings.set(next);
			return next;
		},
		onSuccess: (next) => {
			setSavingField(null);
			setForm(next);
			void queryClient.invalidateQueries({ queryKey: updateSettingsQueryKey });
		},
		onError: () => {
			setSavingField(null);
			const previous = queryClient.getQueryData<UpdateSettings>(updateSettingsQueryKey);
			if (previous) setForm(previous);
		},
	});

	const channelOptions: { value: PrimaryValue; label: string }[] = [
		{ value: "latest", label: t("settings.updates.channel.stable") },
		{ value: "nightly", label: t("settings.updates.channel.nightly") },
		{ value: "rc", label: t("settings.updates.channel.rc") },
		{ value: "feature", label: t("settings.updates.channel.feature") },
	];
	// Release Candidate and feature builds exist only in Developer Mode. Main
	// saves RC as Stable once Developer Mode is off; mirror that until it refetches.
	const homeChannel: UpdateChannel = form.channel === "rc" && !developerMode ? "latest" : form.channel;
	const primaryValue: PrimaryValue = developerMode && (form.feature !== null || showFeature) ? "feature" : homeChannel;

	const setEnabled = (enabled: boolean) => {
		setSavingField("automatic");
		const next = { ...formRef.current, enabled };
		setForm(next);
		save.mutate(next);
	};

	const handlePrimaryChannel = (value: PrimaryValue) => {
		if (value === "feature") {
			setShowFeature(true);
			return;
		}
		setShowFeature(false);
		setSavingField("channel");
		const next = {
			...formRef.current,
			channel: value,
			nightlyAck: value === "nightly",
			feature: null,
		};
		const from = releaseChannelFrom(formRef.current);
		const to = releaseChannelFrom(next);
		setForm(next);
		save.mutate(next);
		if (from !== to) {
			// Reported on the switch rather than inferred later, because someone who
			// moves to nightly and does not update yet is on nightly by intent while
			// still running a stable build.
			setReleaseChannelContext(to);
			void captureRendererEvent("ao.renderer.update_channel_changed", { from_channel: from, to_channel: to });
		}
		const requestId = nextUpdateRequestId("channel-update");
		setChannelSwitch({ channel: value, requestId });
		startManualCheck(requestId);
		void aoBridge.updates
			.check({ settings: next, requestId })
			.catch(() => {
				setChannelSwitch((pending) => (pending?.requestId === requestId ? null : pending));
			})
			.finally(() => finishManualCheck(requestId));
	};

	const confirmPinBuild = async () => {
		if (!pendingPin) return;
		const { pr } = pendingPin;
		setPendingPin(null);
		const next = { ...formRef.current, feature: { pr } };
		setForm(next);
		const requestId = nextUpdateRequestId();
		autoProgressRef.current = requestId;
		handledStatusRef.current = null;
		try {
			await aoBridge.updates.check({ settings: next, requestId });
			void queryClient.invalidateQueries({ queryKey: updateSettingsQueryKey });
		} catch {
			if (autoProgressRef.current === requestId) autoProgressRef.current = null;
			void queryClient.invalidateQueries({ queryKey: updateSettingsQueryKey });
		}
	};

	const handleReturnToHome = async () => {
		setShowFeature(false);
		// Optimistic; the main process clears the pin against persisted state.
		setForm({ ...formRef.current, feature: null });
		const requestId = nextUpdateRequestId();
		autoProgressRef.current = requestId;
		handledStatusRef.current = null;
		try {
			// Single updater-serialized op: clears the pin and checks the home channel
			// atomically, so a concurrent settings-write cannot restore the pin.
			await aoBridge.updates.returnHome(requestId);
			void queryClient.invalidateQueries({ queryKey: updateSettingsQueryKey });
		} catch {
			if (autoProgressRef.current === requestId) autoProgressRef.current = null;
			// The optimistic form update may now disagree with disk; re-sync to truth.
			void queryClient.invalidateQueries({ queryKey: updateSettingsQueryKey });
		}
	};

	const activeQuery = useQuery({
		queryKey: ["feature-active"],
		queryFn: () => aoBridge.featureBuilds.getActive(),
	});
	const activeBuild = activeQuery.data ?? null;
	// Show the escape hatch whenever a feature build is running or pinned.
	const featurePr = activeBuild?.pr ?? (developerMode ? null : (form.feature?.pr ?? null));

	return (
		<>
			<SettingsSection title={t("settings.updates.versionSection")} sectionId="updates" titleHidden={titleHidden} grouped groupClassName="settings-even-rows">
				<UpdateActions
					status={manualCheckFailure ? { ...status, state: "error", message: manualCheckFailure, errorInfo: undefined } : status}
					manualCheckRequestId={manualCheckRequestId}
					startManualCheck={startManualCheck}
					finishManualCheck={finishManualCheck}
					channelSwitch={channelSwitch}
				/>

				{featurePr != null && (
					<SettingsRow
						activatesControl={false}
						label={activeBuild
							? t("settings.updates.onFeatureBuild", { pr: featurePr })
							: t("settings.updates.featurePinned", { pr: featurePr })}
						description={t("settings.updates.featureTracking", { pr: featurePr })}
					>
						<Button type="button" variant="quiet" size="sm" onClick={() => void handleReturnToHome()}>
							{homeChannel === "nightly" ? t("settings.updates.returnToNightly")
								: homeChannel === "rc" ? t("settings.updates.returnToRc")
								: t("settings.updates.returnToStable")}
						</Button>
					</SettingsRow>
				)}
			</SettingsSection>

			<SettingsSection title={t("settings.updates.preferencesSection")} grouped groupClassName="settings-even-rows">
				<SettingsRow
					label={t("settings.updates.automatic")}
					description={t("settings.updates.automaticHelp")}
				>
					<Switch
						aria-label={t("settings.updates.automatic")}
						checked={form.enabled}
						onCheckedChange={setEnabled}
						disabled={savingField === "automatic"}
					/>
				</SettingsRow>

				<SettingsRow
					label={t("settings.updates.channel")}
					description={
						primaryValue === "nightly" ? (
							// A standing property of the chosen channel, not an alert:
							// --color-warning is one step from --destructive, and a
							// permanent note in it read as a permanent failure. Red is
							// kept for states that are actually broken and actionable.
							// It stands in for the generic help so the row keeps one line.
							<span className="nightly-warning">{t("settings.updates.nightlyWarning")}</span>
						) : primaryValue === "rc" ? (
							t("settings.updates.rcHelp")
						) : (
							t("settings.updates.channelHelp")
						)
					}
				>
					<SettingsOptionMenu
						aria-label={t("settings.updates.channel")}
						value={primaryValue}
						options={developerMode ? channelOptions : channelOptions.filter((option) => option.value !== "feature" && option.value !== "rc")}
						onChange={handlePrimaryChannel}
						disabled={savingField === "channel"}
					/>
				</SettingsRow>

				{primaryValue === "feature" && (
					<FeatureBuildsSelect
						currentPr={form.feature?.pr ?? null}
						onPin={(pr, title) => setPendingPin({ pr, title })}
					/>
				)}

				{save.isError && (
					<p role="alert" className="settings-content-row text-xs text-error">
						{save.error instanceof Error ? save.error.message : t("settings.updates.saveFailed")}
					</p>
				)}
			</SettingsSection>
			<ConfirmDialog
				open={pendingPin !== null}
				title={t("settings.updates.switchFeatureTitle")}
				description={pendingPin ? t("settings.updates.switchFeatureBody", pendingPin) : null}
				confirmLabel={t("settings.updates.confirm")}
				onConfirm={() => void confirmPinBuild()}
				onOpenChange={(open) => !open && setPendingPin(null)}
			/>
		</>
	);
}

function FeatureBuildsSelect({
	currentPr,
	onPin,
}: {
	currentPr: number | null;
	onPin: (pr: number, title: string) => void;
}) {
	const { t } = useTranslation();
	const buildsQuery = useQuery({ queryKey: ["feature-builds"], queryFn: () => aoBridge.featureBuilds.list() });
	const builds = buildsQuery.data ?? [];

	if (!buildsQuery.isLoading && builds.length === 0) {
		return <div className="settings-row-bar text-sm text-settings-muted">{t("settings.updates.noFeatureReleases")}</div>;
	}

	return (
		<SettingsRow label={t("settings.updates.featureBuild")}>
			<SettingsOptionMenu
				aria-label={t("settings.updates.featureBuild")}
				value={currentPr === null ? "__none__" : currentPr.toString()}
				placeholder={t("settings.updates.selectFeature")}
				options={builds.map((build) => ({ value: build.pr.toString(), label: `PR #${build.pr}: ${build.title}` }))}
				disabled={buildsQuery.isLoading}
				onChange={(value) => {
					const build = builds.find((item) => item.pr === Number(value));
					if (build) onPin(build.pr, build.title);
				}}
			/>
		</SettingsRow>
	);
}

function UpdateActions({
	status,
	manualCheckRequestId,
	startManualCheck,
	finishManualCheck,
	channelSwitch,
}: {
	status: UpdateStatus;
	manualCheckRequestId: string | null;
	startManualCheck: (requestId: string) => void;
	finishManualCheck: (requestId: string, error?: unknown) => void;
	channelSwitch: { channel: UpdateChannel; requestId: string } | null;
}) {
	const { t, i18n } = useTranslation();
	const locale = i18n.resolvedLanguage ?? i18n.language;
	const version = useQuery({ queryKey: ["app-version"], queryFn: () => aoBridge.app.getVersion() });
	const [installPending, setInstallPending] = useState(false);
	const requestUpdateInstall = useRequestUpdateInstall(setInstallPending);
	const installed = parseNightlyVersion(version.data);
	const downloadButtonRef = useRef<HTMLButtonElement | null>(null);
	const restartButtonRef = useRef<HTMLButtonElement | null>(null);
	const checkButtonRef = useRef<HTMLButtonElement | null>(null);
	const restoreActionFocusRef = useRef(false);
	const setCheckButtonRef = useCallback((node: HTMLButtonElement | null) => {
		// Check steps aside while an update is available or downloading; keep focus
		// on the page when it leaves under the keyboard.
		if (!node && checkButtonRef.current && checkButtonRef.current === document.activeElement) restoreActionFocusRef.current = true;
		checkButtonRef.current = node;
	}, []);
	const statusLineRef = useRef<HTMLDivElement | null>(null);
	const setDownloadButtonRef = useCallback((node: HTMLButtonElement | null) => {
		// Capture focus before React removes the download action from the DOM.
		if (!node && downloadButtonRef.current && downloadButtonRef.current === document.activeElement) restoreActionFocusRef.current = true;
		downloadButtonRef.current = node;
	}, []);
	useLayoutEffect(() => {
		if (!restoreActionFocusRef.current) return;
		restoreActionFocusRef.current = false;
		if (document.activeElement !== document.body) return;
		const nextAction = restartButtonRef.current ?? downloadButtonRef.current ?? checkButtonRef.current;
		// A fast failure can arrive inside the manual-check minimum busy window.
		if (nextAction?.disabled) statusLineRef.current?.focus();
		else nextAction?.focus();
	});

	const manualCheckPending = manualCheckRequestId !== null;
	const checking = status.state === "checking" || manualCheckPending;
	const downloading = status.state === "downloading" || status.state === "preparing";
	const downloadLabel = downloading ? t("settings.updates.updating") : t("settings.updates.update");
	const updateTargetLabel = status.version ? t("settings.updates.updateTo", { version: `v${status.version}` }) : t("settings.updates.updateToLatest");
	const downloadAccessibleLabel = downloading ? `${downloadLabel} ${updateTargetLabel}` : updateTargetLabel;
	// Only the user's OWN in-flight check blocks the button. A background check
	// also reports "checking", and gating on that swallowed the first click
	// whenever Settings was opened during one — every 15 minutes on nightly.
	// A click during a background check is fine: the main process serializes
	// updater operations, so the manual check simply queues behind it.
	const busy = manualCheckPending || downloading;
	// The minimum-spinner window keeps "checking" on screen briefly after the
	// updater has already answered. Only the Check button shows checking feedback;
	// the status row resumes with the updater's terminal result.
	const displayState: UpdateState = checking && !downloading && status.state !== "error" && status.state !== "downloaded" ? "checking" : status.state;
	const showStatusState = displayState !== "checking";

	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, []);
	const checkedAt = status.checkedAt
		? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(status.checkedAt)
		: null;

	const channelSwitchInFlight = channelSwitch !== null && (!status.requestId || status.requestId === channelSwitch.requestId);
	// Use the live updater state, not displayState: the manual-check minimum
	// spinner time forces displayState back to "checking" even after a channel
	// switch finds an update, which would hide this guidance until the timer fires.
	// Not shown for "downloaded": the status line already says "Downloaded.
	// Restart to finish updating." and names the build under it, so adding
	// "Restart to switch to Nightly." put two restart sentences side by side.
	const channelSwitchMessage = channelSwitchInFlight &&
		(status.state === "available" || status.state === "downloading")
		? t("settings.updates.channelSwitchUpdate", {
			// Short form: "Restart to switch to Nightly (Pre-release)." reads as a
			// parenthetical stuck mid-sentence. The suffix belongs in the picker.
			channel: channelSwitch.channel === "nightly" ? t("settings.updates.channel.nightlyShort")
				: channelSwitch.channel === "rc" ? t("settings.updates.channel.rcShort")
				: t("settings.updates.channel.stable"),
		})
		: null;

	const checkNow = async () => {
		const requestId = nextUpdateRequestId("manual-update");
		startManualCheck(requestId);
		try {
			await aoBridge.updates.check({ requestId });
		} catch (error) {
			finishManualCheck(requestId, error);
		} finally {
			finishManualCheck(requestId);
		}
	};

	// While the person's own check runs, the button owns the "checking" feedback
	// and the status row keeps the updater's last answer, so the row never
	// empties and refills. It reads "Checking…" only when the updater itself is.
	const rowState: UpdateState = showStatusState ? displayState : status.state;
	const statusCopy = updateStatusCopy(rowState, status, t);
	const bytes = status.transferred !== undefined && status.total !== undefined
		? t("settings.updates.bytes", { downloaded: (status.transferred / 1_000_000).toFixed(1), total: (status.total / 1_000_000).toFixed(1) })
		: null;
	// Channel-switch guidance joins the detail line rather than adding a third
	// line; the target version goes last, so it is the part that truncates.
	const detailParts = [bytes, channelSwitchMessage, statusCopy.detail].filter((part): part is string => part !== null);
	const showCheck = status.state !== "available" && !downloading;
	const fillPercent = status.state === "preparing" ? 100 : Math.min(100, Math.max(0, status.percent ?? 0));

	// Two rows with one shape. The version row carries the build and the Check
	// action (hidden only while an update is available or downloading); the
	// status row carries one title line, one
	// muted detail line and the primary action (Update, Updating…, Restart).
	// Actions share one size, and download progress fills the Updating button
	// itself, so moving between states does not reflow the card.
	return (
		<>
			<SettingsRow
				label={
					<span
						aria-label={t("settings.updates.currentVersion", { version: version.data ? `v${version.data}` : "…" })}
						title={version.data}
						className="tabular-nums"
						data-testid="app-version"
					>
						{version.data ? `v${installed?.base ?? version.data}` : "…"}
					</span>
				}
				description={installed ? (
					<span className="flex min-w-0 items-baseline gap-1.5">
						<span className="shrink-0">{t("settings.updates.channel.nightlyShort")}</span>
						<span aria-hidden="true">·</span>
						<span className="min-w-0 truncate tabular-nums">
							{t("settings.updates.nightlyBuiltAt", {
								date: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(installed.builtAt),
							})}
						</span>
					</span>
				) : undefined}
			>
				{/* Hidden only while an update is available or downloading, when the
				    status row's own action is the next step and a re-check finds
				    nothing new. It stays beside Restart: hiding it once something was
				    staged left a user whose build would not install with a single
				    dead button and no way to re-check. */}
				{showCheck ? (
					<Button
						loading={manualCheckPending} loadingLabel={t("settings.updates.checking")}
						ref={setCheckButtonRef}
						type="button"
						aria-label={checking ? t("settings.updates.checking") : t("settings.updates.check")}
						aria-describedby={showStatusState ? "update-status-line" : undefined}
						variant="secondary"
						size="sm"
						className="min-w-30"
						onClick={() => void checkNow()}
						disabled={busy}
					>
						{checking && !manualCheckPending ? <WorkingContent label={t("settings.updates.checking")} /> : t("settings.updates.check")}
					</Button>
				) : (
					// Holds the button's height so the row never shrinks when Check
					// steps aside (a stable build has no second line to hold it).
					<span aria-hidden="true" className="block h-control-md" />
				)}
			</SettingsRow>

			<div className="settings-row-bar">
				<div
					ref={statusLineRef}
					id="update-status-line"
					data-testid="update-status-line"
					role="status"
					aria-live="polite"
					aria-atomic="true"
					aria-busy={checking || downloading}
					tabIndex={-1}
					// Two lines tall (20px title + 2px gap + 16px detail) even when a
					// state has no detail line, so the row keeps its height when an
					// update arrives; a wrapped error can still grow it.
					className="flex min-h-[calc(1.25rem+0.125rem+1rem)] min-w-0 flex-1 flex-col justify-center outline-none"
				>
					<p
						className={cn(
							"text-sm leading-5",
							// A failure is a sentence to read in full; every other state is a
							// short label that stays on one line.
							statusCopy.tone === "error" ? "text-pretty text-error" : "truncate text-settings-label",
							rowState === "downloading" && "tabular-nums",
						)}
						// A truncated label stays readable on hover.
						title={statusCopy.tone === "error" ? undefined : statusCopy.label}
					>
						{statusCopy.label}
					</p>
					{detailParts.length > 0 ? (
						<p className="mt-0.5 flex min-w-0 gap-1.5 text-control leading-4 text-settings-muted tabular-nums">
							{detailParts.map((part, index) => (
								<span key={part} className={cn("flex gap-1.5", index === detailParts.length - 1 ? "min-w-0" : "shrink-0")}>
									{index > 0 ? <span aria-hidden="true">·</span> : null}
									<span className="truncate" title={part}>{part}</span>
								</span>
							))}
						</p>
					) : checkedAt ? (
						<p className="mt-0.5 truncate text-control leading-4 text-settings-muted tabular-nums" data-testid="update-checked-at">
							<span title={checkedAt}>{now - status.checkedAt! < 60_000 ? t("settings.updates.checkedJustNow", { defaultValue: "Checked just now" }) : t("settings.updates.checkedMinutesAgo", { defaultValue: "Checked {{count}} minutes ago", count: Math.floor((now - status.checkedAt!) / 60_000) })}</span>
						</p>
					) : null}
					{/* The visible progress is the Updating button's fill; this keeps the
					    value for assistive tech. */}
					{status.state === "downloading" && status.percent !== undefined && (
						<progress aria-label={t("settings.updates.progress")} max={100} value={status.percent} className="sr-only" />
					)}
					{/* The primary error already explains the failed check. Keep a separate
					    notice only when it adds information (for example beside a staged build). */}
					{status.checkError && !(displayState === "error" && status.message === status.checkError) && (
						<UpdateNotice tone="error" text={localizedUpdateError(status.checkError, status.checkErrorInfo, t("settings.updates.updateFailed"), t)} />
					)}
					{!status.checkError && !status.staleCheckNudge && status.checksFailing && (
						<UpdateNotice tone="warning" text={t("settings.updates.checksFailing")} />
					)}
					{status.staleCheckNudge && <UpdateNotice tone="warning" text={t("settings.updates.networkStale")} />}
				</div>
				<div className="flex shrink-0 items-center justify-end gap-2 self-center">
					{/* Reflect every download, including automatic and channel-switch work. */}
					{(status.state === "available" || downloading) && (
						<Button
							ref={setDownloadButtonRef}
							type="button"
							variant={downloading ? "secondary" : "primary"}
							size="sm"
							aria-label={downloadAccessibleLabel}
							aria-describedby="update-status-line"
							aria-disabled={downloading}
							className="relative isolate min-w-30 aria-disabled:cursor-wait"
							onClick={() => {
								if (!downloading) void requestUpdateDownload();
							}}
						>
							{downloading ? (
								<span
									aria-hidden="true"
									data-testid="update-progress-fill"
									className="pointer-events-none absolute inset-y-0 left-0 -z-10 rounded-[inherit] bg-current/15 transition-[width] duration-moderate ease-out motion-reduce:transition-none"
									style={{ width: `${fillPercent}%` }}
								/>
							) : null}
							{downloadLabel}
						</Button>
					)}
					{(!downloading && (status.state === "downloaded" || (status.staged && status.staged.ready !== false))) && (
						// Opens the restart confirmation rather than installing outright:
						// installing quits the app, which costs a turn on any chat session
						// running a daemon-owned driver.
						<Button
							ref={restartButtonRef}
							loading={installPending}
							loadingLabel={t("update.restart.preparing")}
							type="button"
							variant="primary"
							size="sm"
							className="min-w-30"
							onClick={requestUpdateInstall}
						>
							{t("settings.updates.restartInstall")}
						</Button>
					)}
				</div>
			</div>

			{/* Release notes used to live only in the restart confirmation, so
			    skipping that dialog when nothing is at risk would have hidden them
			    entirely. The shared renderer keeps contributor handles out while
			    preserving linked PR numbers. */}
			{(status.state === "downloaded" || status.staged) && status.releaseNotes ? (
				<div className="settings-content-row flex flex-col gap-1.5" data-testid="update-release-notes">
					<p className="text-sm font-medium text-settings-label">{t("update.restart.whatsNew")}</p>
					<DesktopReleaseNotes
						notes={status.releaseNotes}
						textClassName="harness-list-scrollbar max-h-40 overflow-y-auto overscroll-contain pr-2 pb-1 text-pretty text-sm leading-5 text-settings-label"
					/>
				</div>
			) : null}
		</>
	);
}

/** Inline caution/failure note under the status line: tone and icon, no box. */
function UpdateNotice({ tone, text }: { tone: "warning" | "error"; text: string }) {
	return (
		<p className={cn("flex items-start gap-1.5 text-xs leading-4", tone === "warning" ? "text-warning" : "text-error")}>
			<AlertTriangle className="mt-[1.5px] size-icon-sm shrink-0" aria-hidden="true" />
			<span className="min-w-0">{text}</span>
		</p>
	);
}

/**
 * Title and detail for the status row. Every state gets a visible title:
 * `available` used to be suppressed entirely (the button was the only clue)
 * and `checking` was rendered `sr-only`, which meant a check in progress and a
 * wedged check looked identical — an empty panel.
 */
function updateStatusCopy(
	state: UpdateState,
	status: UpdateStatus,
	t: TFunction,
): { label: string; detail: string | null; tone: "default" | "error" } {
	switch (state) {
		case "checking":
			return { label: t("settings.updates.checking"), detail: null, tone: "default" };
		case "available":
			return { label: t("settings.updates.availableNow"), detail: targetDetail(status, t), tone: "default" };
		case "downloading":
			return {
				label: status.percent === undefined
					? t("settings.updates.startingDownload", { defaultValue: "Starting download…" })
					: t("settings.updates.downloading", { percent: status.percent }),
				detail: targetDetail(status, t),
				tone: "default",
			};
		case "preparing":
			return { label: t("settings.updates.preparing", { defaultValue: "Preparing update…" }), detail: targetDetail(status, t), tone: "default" };
		case "downloaded":
			return { label: t("settings.updates.downloaded"), detail: targetDetail(status, t), tone: "default" };
		case "not-available":
			return { label: t("settings.updates.latest"), detail: null, tone: "default" };
		case "unsupported":
			return { label: status.message ?? t("settings.updates.needInstalledApp"), detail: null, tone: "default" };
		case "error":
			return {
				// The main process already rewrites updater failures and says what they
				// mean, so the sentence is localized here; the English fallback still
				// keeps a dump it has not learned yet out of Settings (#5755).
				label: status.netError
					? t("settings.updates.netErrorRestartGuidance")
					: localizedUpdateError(status.message, status.errorInfo, t("settings.updates.updateFailed"), t),
				// Name the build being held back (a full disk refuses staging, a
				// download failed) so the user still learns what they are missing.
				detail: status.version ? t("settings.updates.availableVersion", { version: status.version }) : null,
				tone: "error",
			};
		default:
			return { label: t("settings.updates.notChecked"), detail: null, tone: "default" };
	}
}

function targetDetail(status: UpdateStatus, t: TFunction): string | null {
	return status.version ? t("settings.updates.targetVersion", { version: status.version }) : null;
}
