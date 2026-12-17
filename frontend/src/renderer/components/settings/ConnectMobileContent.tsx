import { CloudSuggestionLidRow } from "../cloud-suggestions/CloudSuggestionLidRow";
import { apiErrorException } from "../../lib/api-error-exception";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Coffee, Copy, Eye, EyeOff, Globe, Info, Loader2, MonitorSmartphone, Network, QrCode, RotateCcw, Smartphone, TriangleAlert } from "@/components/app-icons";
import { apiClient } from "../../lib/api-client";
import { fetchPairingCode, mobilePairingCodeQueryKey, PAIRING_CODE_REFRESH_MS } from "../../lib/mobile-pairing-code";
import { mobileStatusQueryKey } from "../../lib/mobile-status-key";
import { fetchDevices, mobileDevicesQueryKey } from "./MobileDevicesSection";
import { useSettings } from "../../hooks/useSettings";
import { useStayAwake } from "../../hooks/useStayAwake";
import { useUiStore } from "../../stores/ui-store";
import { aoBridge } from "../../lib/bridge";
import { useCloudSession } from "../../lib/cloud-session";
import { AccountHostSyncError, deleteAccountRemoteHost } from "../../lib/account-remote-hosts";
import { linkThisComputer } from "../../lib/link-this-computer";
import { isDevelopmentBuild } from "../../lib/build-channel";
import { captureRendererEvent } from "../../lib/telemetry";
import { ANDROID_PLAY_STORE_URL, IOS_APP_STORE_URL } from "./ConnectMobileGetApp";
import { type SetupMode } from "./ConnectMobileSetup";
import { PAIRING_QR_VERSION, QrCanvas } from "./QrCanvas";
import { PairingQr } from "./PairingQr";
import { scramblePairingCodes } from "./qrScramble";
import { InstallCloudflared } from "./InstallCloudflared";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";

// The pairing panel is a fixed 240px square (size-60) so the card stays short
// and a code change can never move the layout. Codes are drawn at that size.
const QR_CODE_SIZE = 240;
const STORE_QR_SIZE = 140;

const STORE_LINKS = [
	{
		key: "ios",
		Icon: AppleIcon,
		url: IOS_APP_STORE_URL,
		labelKey: "mobile.ios",
		ariaKey: "mobile.iosStoreAria",
		testId: "ios-store-qr",
	},
	{
		key: "android",
		Icon: AndroidIcon,
		url: ANDROID_PLAY_STORE_URL,
		labelKey: "mobile.android",
		ariaKey: "mobile.androidSignupAria",
		testId: "android-play-qr",
	},
] as const;


import {
	buildPairingOffer,
	pairingCodeUrl,
	type PairingEndpoint,
} from "../../lib/pairing-payload";

export { mobileStatusQueryKey };

// One scan gives the mobile app every value required to connect. Keep the
// secure key absent for plaintext payloads so older mobile builds can decode
// the same bytes they already understand.
export function pairingPayload(host: string, port: number, password: string, secure?: boolean): string {
	return JSON.stringify(secure ? { v: 1, host, port, password, secure: true } : { v: 1, host, port, password });
}

/**
 * The value encoded into the pairing QR.
 *
 * Prefers the v2 deep link, which carries every endpoint the daemon advertises
 * so the phone can race them, and opens the app straight from the system
 * camera. The payload rides in the fragment, so the connection token never
 * reaches a server even when the link is opened in a browser.
 *
 * Falls back to the v1 payload when the daemon advertises no endpoints — an
 * older daemon, or one whose network is not up yet. Showing a dead v2 QR there
 * would be worse than the pairing that already works.
 */
export function qrValueFor(input: {
	hostId: string;
	host: string;
	platform: string;
	password: string;
	endpoints: readonly PairingEndpoint[];
}): string {
	// v2 only. The phone no longer accepts v1: those codes predate the identity
	// probe the race uses to verify a machine before sending it a credential, so
	// a daemon old enough to need one could never complete a race anyway. An
	// empty endpoint list means there is nothing to advertise yet, and the panel
	// shows the preparing state rather than a code — see qrIsReady.
	return pairingCodeUrl(
		buildPairingOffer({
			endpoints: input.endpoints,
			password: input.password,
			hostId: input.hostId,
			name: input.host,
			platform: input.platform,
		}),
		PAIRING_LINK_BASE,
	);
}

/**
 * How often to re-read mobile status, or false to stop.
 *
 * The connector takes roughly half a minute to become advertisable, and the
 * status query is otherwise fetched once on open and refetched only after a
 * mutation. Without this the modal would sit on "Preparing remote access…"
 * indefinitely while the daemon had long since finished.
 *
 * Polls only while there is a transient state to wait out, so an idle modal
 * does not keep hitting the daemon for the rest of the session.
 */
type PairingReadinessStatus = {
	enabled: boolean;
	noPublicTunnel?: boolean;
	endpoints?: readonly PairingEndpoint[];
	tunnel?: {
		supported?: boolean;
		running: boolean;
		ready: boolean;
		lastError?: string;
		[k: string]: unknown;
	};
};

function pairingIsPending(status: PairingReadinessStatus | undefined): boolean {
	if (!status?.enabled) return false;
	if (!status.endpoints || status.endpoints.length === 0) return true;
	if (status.noPublicTunnel === true) return false;
	const tunnel = status.tunnel;
	if (!tunnel || tunnel.ready || tunnel.lastError) return false;
	// A cloudflared download counts: the connector starts when it lands.
	return tunnel.supported === true || tunnel.running || tunnel.installing === true;
}

export function mobileStatusRefetchInterval(status: PairingReadinessStatus | undefined): number | false {
	return pairingIsPending(status) ? MOBILE_STATUS_POLL_MS : false;
}

const MOBILE_STATUS_POLL_MS = 2_000;

/**
 * Whether the pairing QR is safe to show.
 *
 * Pairing can start as soon as any endpoint is reachable. Remote access is
 * optional and can take up to a minute to start, so it must not block a LAN
 * code. The status query continues polling while the tunnel starts and the QR
 * is refreshed with the remote endpoint once the daemon advertises it.
 *
 * A daemon that does not report endpoints at all predates the endpoint race.
 * It has no tunnel to wait for, and its QR still works, so it is shown — the
 * absence of the field is not the same as an empty list.
 */
export function qrIsReady(status: PairingReadinessStatus): boolean {
	if (!status.enabled) return false;
	// Nothing to encode: a v2 code carries the endpoint list, and there is no
	// longer a v1 form to fall back to. An absent list is as unready as an empty
	// one — it means the daemon has not told us where it can be reached.
	if (!status.endpoints || status.endpoints.length === 0) return false;
	return true;
}

/**
 * "failed" when the code on screen has no public tunnel because remote access
 * could not start, or null. Without the tunnel the code reaches this machine
 * from elsewhere only over Tailscale, if it carries a tailnet address, and a
 * LAN-only code looks identical to a complete one, so the panel says so.
 * While the tunnel is still starting nothing is said: the code refreshes by
 * itself once it is up. cloudflared being absent is stated separately
 * (remoteAccessUnavailable), and opting out of the tunnel is the user's own
 * choice, so neither is reported.
 */
export function localOnlyReason(status: PairingReadinessStatus): "failed" | null {
	if (!status.enabled || !status.endpoints || status.endpoints.length === 0) return null;
	if (status.endpoints.some((e) => e.kind === "tunnel")) return null;
	if (status.noPublicTunnel === true || status.tunnel?.supported === false) return null;
	if (status.tunnel?.lastError) return "failed";
	return null;
}

/** The Settings opening the sidebar's auto-start last ran for. Settings makes a
 * new object for every opening; kept outside the component, it survives the
 * Mobile page unmounting when the user visits another page and comes back. */
let pairingHandledFor: unknown = null;

/** The app's registered scheme (app.json `expo.scheme`), not a universal link:
 * it works today, with no association files to host and no store listing
 * required. Universal links can be added later without changing the payload. */
const PAIRING_LINK_BASE = "aomobile://pair";

/** A decoy with the same payload shape as a real pairing offer, drawn at the
 * same pinned QR version, so the blurred preview looks like the code it
 * becomes. */
function placeholderQrValue(status?: { hostId?: string; host?: string; password?: string }): string {
	return scramblePairingCodes(1, {
		...(status?.hostId ? { hostIdLength: status.hostId.length } : {}),
		...(status?.host ? { nameLength: status.host.length } : {}),
		...(status?.password ? { tokenLength: status.password.length } : {}),
	})[0];
}

function AppleIcon({ className }: { className?: string }) {
	return (
		<svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 384 512">
			<path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3Z" />
		</svg>
	);
}

function AndroidIcon({ className }: { className?: string }) {
	return (
		<svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 576 512">
			<path d="M420.55 301.93a24 24 0 1 1 24-24 24 24 0 0 1-24 24m-265.1 0a24 24 0 1 1 24-24 24 24 0 0 1-24 24m273.7-144.48 47.94-83a10 10 0 1 0-17.27-10l-48.54 84.07a301.25 301.25 0 0 0-246.56 0L116.18 64.45a10 10 0 1 0-17.27 10l47.94 83C64.53 202.22 8.24 285.55 0 384h576c-8.24-98.45-64.54-181.78-146.85-226.55" />
		</svg>
	);
}

/** One store in the segmented control: platform icon and name. */
const STORE_SEGMENT_CLASS =
	"inline-flex items-center gap-1.5 px-2.5 text-settings-label transition-colors duration-(--duration-fast) hover:bg-[color-mix(in_oklch,var(--color-bg-settings-input),var(--foreground)_6%)]";

interface MobileStatus {
	enabled: boolean;
	/** An AO account holds this machine's account token, listed or not. */
	accountLinked?: boolean;
	/** The account that holds it, when the link said which. */
	accountOwner?: string;
	/** AO Cloud refused the last address publish: no listing holds the current token. */
	accountLinkRefused?: boolean;
	/** User intent, independent of whether cloudflared is installed or running. */
	noPublicTunnel?: boolean;
	useTailscale?: boolean;
	browserRemoteAccess?: boolean;
	/** This machine's stable identity, echoed into the pairing code so the phone
	 * can verify the endpoints it races. Optional: a daemon predating the
	 * endpoint race does not send it, and the QR falls back to the v1 payload. */
	hostId?: string;
	/** Every advertised way to reach this daemon, in preference order. Optional
	 * for the same reason as hostId. */
	endpoints?: PairingEndpoint[];
	/** Managed remote-access connector state, for showing progress while the
	 * tunnel comes up. */
	tunnel?: {
		/** False when this machine has no connector at all — cloudflared is
		 * absent. Distinct from "not started yet", which is running:false. */
		supported?: boolean;
		/** Set while no connector is installed but one is being installed. */
		installing?: boolean;
		running: boolean;
		ready: boolean;
		hostname: string;
		location: string;
		lastError: string;
		/** Set while the connector serves the computer's fixed address. */
		fixed?: boolean;
	};
	host: string;
	tailscaleHost: string;
	port: number;
	password: string;
	requireDeviceCredentials?: boolean;
	warning: string;
	securePairing: {
		enabled: boolean;
		available: boolean;
		active: boolean;
		host: string;
		port: number;
		reason: string;
	};
	/** macOS-only option to hold the machine awake while the bridge is on.
	 * Optional: a daemon predating it does not send the block. */
	keepAwake?: {
		supported: boolean;
		enabled: boolean;
		active: boolean;
		hasBattery: boolean;
		lidClosed?: boolean;
		lidSupported?: boolean;
		lidActive?: boolean;
		lidReason?: string;
	};
}

// As a query function it gets the query's signal, so a cancelled request stops.
export async function fetchMobileStatus({ signal }: { signal?: AbortSignal } = {}): Promise<MobileStatus> {
	const { data, error } = await apiClient.GET("/api/v1/mobile/status", { signal });
	if (error || !data) throw apiErrorException(error);
	return data;
}

const TUNNEL_POLL_MS = 2_000;
// A tunnel usually has its address within half a minute.
const TUNNEL_WAIT_MS = 90_000;

/** The tunnel address in the form the daemon's address publisher sends, so a
 * later publish never rewrites the record and reconnects every device. */
export function tunnelUrl(status: MobileStatus): string | null {
	const tunnel = status.endpoints?.find((endpoint) => endpoint.kind === "tunnel" && endpoint.secure);
	return tunnel ? `https://${tunnel.host}:${tunnel.port}` : null;
}

/** The tailnet HTTPS address Tailscale Serve gives this computer, or null, as Allow access lists it. */
export function tailnetUrl(status: MobileStatus): string | null {
	return status.securePairing?.active && status.securePairing.host ? `https://${status.securePairing.host}` : null;
}

/**
 * Whether an account other than accountId holds this computer's account
 * token. Then accountId's listing of it, if any, names a token the computer
 * no longer accepts. A link that did not name its account counts as held here.
 */
export function heldByAnotherAccount(status: Pick<MobileStatus, "accountLinked" | "accountOwner">, accountId: string): boolean {
	return Boolean(status.accountLinked && status.accountOwner && accountId && status.accountOwner !== accountId);
}

/** Polls until the tunnel has a public address; null when no connector is installed or on its way. */
export async function waitForTunnel(timeoutMessage: string): Promise<{ status: MobileStatus; url: string } | null> {
	let deadline = Date.now() + TUNNEL_WAIT_MS;
	for (;;) {
		const status = await fetchMobileStatus();
		const url = tunnelUrl(status);
		if (url) return { status, url };
		if (status.tunnel?.supported === false) {
			// No connector, and none on its way; one that is starts the tunnel by itself when it lands.
			if (!status.tunnel.installing) return null;
			// The download, tens of MB on a slow link, does not count against the tunnel's start.
			deadline = Date.now() + TUNNEL_WAIT_MS;
		}
		if (status.tunnel?.lastError) throw new Error(status.tunnel.lastError);
		if (Date.now() >= deadline) throw new Error(timeoutMessage);
		await new Promise((resolve) => setTimeout(resolve, TUNNEL_POLL_MS));
	}
}

type KeepAwakeStatus = NonNullable<MobileStatus["keepAwake"]>;

/**
 * Keep awake as last seen, for the one moment nothing better is known: a cold
 * open of this page before the status has loaded (Settings prefetches it, so
 * this is rare). The row is drawn disabled in this state rather than popping
 * in, or flipping, when the status lands.
 */
const KEEP_AWAKE_STORAGE_KEY = "ao.mobile.keepAwake";

function readLastKeepAwake(): KeepAwakeStatus | null {
	try {
		const raw = window.localStorage?.getItem(KEEP_AWAKE_STORAGE_KEY);
		if (!raw) return null;
		const saved = JSON.parse(raw) as Partial<KeepAwakeStatus> | null;
		if (typeof saved?.supported !== "boolean" || typeof saved.enabled !== "boolean") return null;
		return { supported: saved.supported, enabled: saved.enabled, active: false, hasBattery: saved.hasBattery === true, lidClosed: saved.lidClosed === true, lidSupported: saved.lidSupported === true };
	} catch {
		return null;
	}
}

function rememberKeepAwake(keepAwake: KeepAwakeStatus | undefined) {
	try {
		if (!keepAwake) window.localStorage?.removeItem(KEEP_AWAKE_STORAGE_KEY);
		else
			window.localStorage?.setItem(
				KEEP_AWAKE_STORAGE_KEY,
				JSON.stringify({ supported: keepAwake.supported, enabled: keepAwake.enabled, hasBattery: keepAwake.hasBattery, lidClosed: keepAwake.lidClosed, lidSupported: keepAwake.lidSupported }),
			);
	} catch {
		// Storage can be unavailable; the row then waits for the status.
	}
}

export function ConnectMobileContent({ active }: { active: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [copied, setCopied] = useState<"code" | "password" | "address" | null>(null);
	const [passwordShown, setPasswordShown] = useState(false);
	const [optimisticEnabled, setOptimisticEnabled] = useState<boolean | null>(null);
	// The code crossfades only after the user has generated or regenerated one
	// on this visit; opening the page shows whatever exists without a transition.
	const [animateQr, setAnimateQr] = useState(false);
	const copiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Pinned to "lan" while the connection picker below is commented out.
	// setMode is still called by the close-reset effect.
	const [mode, setMode] = useState<SetupMode>("lan");
	/*
	const modeOptions = [
		{ value: "lan", label: t("mobile.lan") },
		{ value: "tailscale", label: t("mobile.tailscale") },
	] satisfies SettingsOption<SetupMode>[];
	*/

	useEffect(() => {
		return () => {
			if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
		};
	}, []);

	// A signed-in computer is linked, and its code carries a fixed address that
	// survives restarts. Signed out, pairing works as it always has, with a
	// quick tunnel whose address changes on restart.
	const { session, status: sessionStatus, configured: signInConfigured } = useCloudSession();
	const { settings } = useSettings();
	const cloudBaseUrl = settings?.cloudControlPlaneUrl ?? "";
	const accountId = session?.user.id ?? "";
	const signedIn = Boolean(cloudBaseUrl && accountId);
	// Why the last link left this computer out of the account.
	const [linkError, setLinkError] = useState("");
	const reportLinkError = (cause: unknown) =>
		setLinkError(cause instanceof Error && cause.message ? cause.message : t("remote.shareThisComputerFailed"));
	/** Returns the host id the account lists now and the one this call added, or "", and whether linking failed. */
	const linkIfSignedIn = async (
		password: string,
		hostId: string,
		options?: { ifListed?: boolean; url?: string },
	): Promise<{ linked: string; added: string; failed: boolean }> => {
		setLinkError("");
		// A development build must not publish its temporary ~/.ao/dev identity
		// beside the installed app's. Allow access remains available when a
		// developer explicitly wants an account listing, and regenerating
		// credentials refreshes that existing listing with { ifListed: true }.
		if (!signedIn || !password || (isDevelopmentBuild() && !options?.ifListed)) return { linked: "", added: "", failed: false };
		// Not fatal: an unlinked computer still gets a quick tunnel, whose
		// address changes on restart. Said, though: after a new password the
		// account's devices hold the old one until a link lands. An AO Cloud
		// without fixed addresses is not linked here, as before them.
		return linkThisComputer(cloudBaseUrl, accountId, hostId, password, options).then(
			(linked) => ({ linked: linked.hostId, added: linked.added ? linked.hostId : "", failed: false }),
			(cause: unknown) => {
				// An account that uses all of its fixed addresses keeps this
				// computer at its quick tunnel's address, as without them.
				if (cause instanceof AccountHostSyncError && cause.status === 409) return { linked: "", added: "", failed: false };
				reportLinkError(cause);
				return { linked: "", added: "", failed: true };
			},
		);
	};
	/** Links this computer when signed in, then starts remote access, which moves a running connector to the fixed address the link gave it, so the code stays valid after restarts. */
	const linkAndStartRemoteAccess = async (password: string, hostId: string) => {
		const { added } = await linkIfSignedIn(password, hostId, isDevelopmentBuild() ? { ifListed: true } : undefined);
		const started = await apiClient.POST("/api/v1/mobile/remote-access");
		if (started.error) {
			// Not left listed at an address nothing serves.
			if (added) await deleteAccountRemoteHost(cloudBaseUrl, added).catch(() => undefined);
			throw apiErrorException(started.error);
		}
		return started.data;
	};
	const relinkAtTailnet = (data: { useTailscale?: boolean; securePairing?: { host: string }; password?: string; hostId?: string }) =>
		data.useTailscale && data.securePairing?.host
			? linkIfSignedIn(data.password ?? "", data.hostId ?? "", { ifListed: true, url: `https://${data.securePairing.host}` })
			: undefined;

	// Opened from the sidebar's Connect mobile, the user asked to pair a phone.
	const settingsModal = useUiStore((state) => state.settingsModal);
	const startPairing = settingsModal?.scope === "global" && settingsModal.startPairing === true;

	const query = useQuery({
		queryKey: mobileStatusQueryKey,
		queryFn: fetchMobileStatus,
		enabled: active,
		// The auto-start below acts only on a fresh read.
		refetchOnMount: startPairing ? "always" : true,
		// Keep refreshing through every enabled-but-not-advertisable startup
		// state — see mobileStatusRefetchInterval.
		refetchInterval: (q) => mobileStatusRefetchInterval(q.state.data),
	});

	const reportedOpen = useRef(false);
	const initialEnabled = query.data?.enabled;
	useEffect(() => {
		if (!active) {
			reportedOpen.current = false;
			setMode("lan");
			setOptimisticEnabled(null);
			return;
		}
		if (initialEnabled === undefined || reportedOpen.current) return;
		reportedOpen.current = true;
		void captureRendererEvent("ao.mobile.connect_opened", { bridge_enabled: initialEnabled });
	}, [active, initialEnabled]);

	const keepAwakeStatus = query.data?.keepAwake;
	const hasStatus = query.data !== undefined;
	useEffect(() => {
		if (hasStatus) rememberKeepAwake(keepAwakeStatus);
	}, [hasStatus, keepAwakeStatus]);

	const invalidate = () => {
		void queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey });
	};

	const serverEnabled = query.data?.enabled;
	useEffect(() => {
		if (optimisticEnabled !== null && serverEnabled === optimisticEnabled) {
			setOptimisticEnabled(null);
		}
	}, [optimisticEnabled, serverEnabled]);

	const enable = useMutation({
		mutationFn: async () => {
			// Signed in or not, it starts as before fixed addresses: an app that
			// quits while the link runs leaves remote access on its quick tunnel,
			// not a computer that only serves this network after a restart. The
			// link usually lands before the quick tunnel's address is advertised.
			const { data, error } = await apiClient.POST("/api/v1/mobile/enable");
			if (error) throw apiErrorException(error);
			if (!signedIn || data?.useTailscale) {
				if (data) await relinkAtTailnet(data);
				return data;
			}
			invalidate(); // the code shows while the computer is linked
			return linkAndStartRemoteAccess(data?.password ?? "", data?.hostId ?? "");
		},
		// The first call can turn the bridge on before the second fails, so read back what is actually on.
		onSettled: invalidate,
		onError: () => setOptimisticEnabled(null),
	});

	// After cloudflared is installed. A bridge that started LAN-only, signed
	// out, is linked first, as enable links it; one already serving remote
	// access was linked when it started.
	const startRemoteAccess = useMutation({
		mutationFn: async () => {
			if (query.data?.noPublicTunnel === true) return linkAndStartRemoteAccess(query.data.password, query.data.hostId ?? "");
			const { data, error } = await apiClient.POST("/api/v1/mobile/remote-access");
			if (error) throw apiErrorException(error);
			return data;
		},
		onSuccess: invalidate,
	});

	const regenerate = useMutation({
		mutationFn: async () => {
			const { data, error } = await apiClient.POST("/api/v1/mobile/regenerate");
			if (error) throw apiErrorException(error);
			invalidate(); // the new password shows at once; linking can take a minute
			// A new password revokes the account link with the old one; link
			// again so the fixed address survives the next restart. Only while
			// remote access is on and the account still lists this computer:
			// a LAN-only computer, or one removed from the account, is not
			// listed again. A lost device signed in to the account is cut off
			// by signing it out of the account; a new password is for
			// password-paired devices.
			if (data && !data.noPublicTunnel) {
				const { linked, failed } = await linkIfSignedIn(data.password ?? "", data.hostId ?? "", { ifListed: true });
				// An AO Cloud without fixed addresses, or an account that uses all of them,
				// links nothing without a url, and the account would keep the old token:
				// it lists the tunnel's address instead.
				if (signedIn && !linked && !failed) {
					void waitForTunnel(t("remote.shareThisComputerTimeout"))
						.then((ready) => ready && linkThisComputer(cloudBaseUrl, accountId, data.hostId ?? "", data.password ?? "", { ifListed: true, url: ready.url }))
						.catch(reportLinkError);
				}
			} else if (data) {
				await relinkAtTailnet(data);
			}
			return data;
		},
		onSuccess: invalidate,
	});

	// Off is a pause: the computer stays in the account at its fixed address,
	// and on brings it back there. Allow access is where it leaves the account.
	const disable = useMutation({
		mutationFn: async () => {
			const { error } = await apiClient.POST("/api/v1/mobile/disable");
			if (error) throw apiErrorException(error);
		},
		// Shutdown can finish before returning an error. Refresh the actual
		// server state while retaining the mutation error for the user.
		onSettled: invalidate,
		onError: () => setOptimisticEnabled(null),
	});

	const setSecure = useMutation({
		mutationFn: async (secureEnabled: boolean) => {
			const { data, error } = await apiClient.POST("/api/v1/mobile/secure-pairing", { body: { enabled: secureEnabled } });
			if (error) throw apiErrorException(error);
			return data;
		},
		onSuccess: invalidate,
	});

	// Share wake ownership with the sidebar; mobile also opts into lid-closed wake.
	const stayAwake = useStayAwake(active);


	const setBrowserRemoteAccess = useMutation({
		mutationFn: async (browserRemoteAccess: boolean) => {
			const { data, error } = await apiClient.POST("/api/v1/mobile/browser-control", { body: { enabled: browserRemoteAccess } });
			if (error) throw apiErrorException(error);
			return data;
		},
		onMutate: async (browserRemoteAccess) => {
			await queryClient.cancelQueries({ queryKey: mobileStatusQueryKey });
			const previous = queryClient.getQueryData<MobileStatus>(mobileStatusQueryKey);
			if (previous) queryClient.setQueryData<MobileStatus>(mobileStatusQueryKey, { ...previous, browserRemoteAccess });
			return { previous };
		},
		onError: (_error, _enabled, context) => {
			if (context?.previous) queryClient.setQueryData(mobileStatusQueryKey, context.previous);
		},
		onSettled: invalidate,
	});

	// TLS turns itself on wherever Tailscale exists — it is not a switch, and it
	// is deliberately not tied to the connection picker. iOS refuses cleartext
	// to a 100.x address, so a Tailscale pairing without it works on Android and
	// fails on iPhone with nothing on either side to say why. Keying this to a
	// UI mode would mean hiding that picker also silently disables TLS, which is
	// the opposite of what a hidden control should do.
	//
	// secureAttempted keeps it to one attempt per panel session: a tailnet with
	// no certificates fails every time, and retrying on each status poll would
	// hammer the daemon. secureReasonText surfaces the failure; reopening the
	// panel is the retry.
	const secureAttempted = useRef(false);
	useEffect(() => {
		if (!active) {
			secureAttempted.current = false;
			return;
		}
		// No tailnet address on this machine means nothing for TLS to serve.
		if (!query.data?.tailscaleHost) return;
		const secure = query.data?.securePairing;
		if (!secure || secure.enabled || !secure.available) return;
		if (secureAttempted.current || setSecure.isPending) return;
		secureAttempted.current = true;
		setSecure.mutate(true);
	}, [active, query.data?.tailscaleHost, query.data?.securePairing, setSecure]);

	const status = query.data;
	const enabled = optimisticEnabled ?? status?.enabled ?? false;
	const devices = useQuery({ queryKey: mobileDevicesQueryKey, queryFn: fetchDevices, enabled: active && status?.enabled === true });
	// The QR carries this one-time code, not the password. Settings prefetches it for the first paint.
	const pairing = useQuery({
		queryKey: mobilePairingCodeQueryKey,
		queryFn: fetchPairingCode,
		enabled: active && status?.enabled === true,
		refetchInterval: PAIRING_CODE_REFRESH_MS,
		refetchIntervalInBackground: true,
		staleTime: PAIRING_CODE_REFRESH_MS,
	});
	// A hidden window or a sleeping Mac can outlive a code, so its expiry is checked every 30 seconds.
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		const timer = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, [active]);
	const codeExpired = pairing.data !== undefined && now >= pairing.data.expiresAt;
	useEffect(() => {
		if (codeExpired) void queryClient.invalidateQueries({ queryKey: mobilePairingCodeQueryKey });
	}, [codeExpired, queryClient]);
	const pairingCode = pairing.data && !codeExpired ? pairing.data.code : "";
	// Offered only once the QR could be drawn: before that, the address is what is missing.
	const pairingCodeFailed = pairing.isError && pairingCode === "" && qrIsReady({ enabled, endpoints: status?.endpoints, tunnel: status?.tunnel });
	// A code is spent when a device pairs, and a new password drops unused
	// codes: either change fetches the next one.
	const codeSpentBy = devices.data === undefined || !status ? null : `${status.password}|${devices.data.map((device) => device.id).join(",")}`;
	const lastCodeSpentBy = useRef<string | null>(null);
	useEffect(() => {
		if (codeSpentBy === null) return;
		if (lastCodeSpentBy.current !== null && lastCodeSpentBy.current !== codeSpentBy) {
			// Reset, not invalidated: the spent code must not stay on screen while, or if, its replacement fails.
			void queryClient.resetQueries({ queryKey: mobilePairingCodeQueryKey });
		}
		lastCodeSpentBy.current = codeSpentBy;
	}, [codeSpentBy, queryClient]);
	const secureActive = mode === "tailscale" && (status?.securePairing?.active ?? false);
	// Tunnel-only hosts deliberately have no LAN address. Use the same daemon
	// endpoint list for both the offer and the address shown beside it.
	const activeEndpoint = status?.endpoints?.[0];
	const activeHost = activeEndpoint?.host ?? "";
	const activePort = activeEndpoint?.port ?? 0;
	const noEndpointAvailable =
		!activeEndpoint &&
		(status?.noPublicTunnel === true || status?.tunnel?.supported === false || Boolean(status?.tunnel?.lastError));
	// No connector on this machine at all: cloudflared is absent and nothing
	// installs it. Pairing still works on the local network, so this is a
	// caveat to state rather than a failure to block on.
	const remoteAccessUnavailable = !status?.useTailscale && status?.tunnel?.supported === false;
	const localOnly = status ? localOnlyReason({ ...status, enabled }) : null;
	const viaTailscale = status?.endpoints?.some((e) => e.kind === "tailscale") ?? false;
	const secureBlocked = mode === "tailscale" && (status?.securePairing?.enabled ?? false) && !secureActive;

	const busy =
		enable.isPending ||
		startRemoteAccess.isPending ||
		regenerate.isPending ||
		disable.isPending ||
		setSecure.isPending ||
		setBrowserRemoteAccess.isPending ||
		stayAwake.busy;

	const clearActionErrors = () => {
		enable.reset();
		startRemoteAccess.reset();
		regenerate.reset();
		disable.reset();
		setSecure.reset();
		setBrowserRemoteAccess.reset();
		setLinkError("");
	};

	const tailscaleLink = status?.useTailscale && status.securePairing?.active ? `https://${status.securePairing.host}` : "";
	const copy = async (what: "code" | "password" | "address") => {
		const text = what === "code" ? pairingCode : what === "address" ? tailscaleLink : status?.password;
		if (!text) return;
		try {
			await navigator.clipboard.writeText(text);
			setCopied(what);
			if (copiedTimeoutRef.current) clearTimeout(copiedTimeoutRef.current);
			copiedTimeoutRef.current = setTimeout(() => setCopied(null), 1500);
		} catch {
			// Clipboard can reject (permissions / non-secure context).
		}
	};

	const reportToggle = (next: boolean, outcome: "succeeded" | "failed") => {
		void captureRendererEvent("ao.mobile.bridge_toggled", { enabled: next, outcome });
	};

	const turnOn = (report: boolean) => {
		if (busy || enabled) return;
		clearActionErrors();
		setAnimateQr(true);
		setOptimisticEnabled(true);
		enable.mutate(undefined, report ? {
			onSuccess: () => reportToggle(true, "succeeded"),
			onError: () => reportToggle(true, "failed"),
		} : undefined);
	};
	const startBridge = () => turnOn(true);

	// From the sidebar, Connect Mobile turns on without a second click, once
	// per opening, and only if a fresh read says it is off: every enable makes
	// a new password, so a cached "off" for a running bridge would disconnect
	// its phones. Sign-in must have loaded, since enable links a signed-in
	// computer. Not a toggle the user made, so not reported as one. Browsing
	// to this page from Settings turns nothing on.
	useEffect(() => {
		if (!startPairing || pairingHandledFor === settingsModal) return;
		if (!active || !query.isFetchedAfterMount || query.isFetching || query.isError || busy) return;
		if (sessionStatus === "loading" || settings === undefined) return;
		pairingHandledFor = settingsModal;
		if (query.data?.enabled === false) turnOn(false);
	});

	const actionError =
		(enable.error instanceof Error && enable.error.message) ||
		(startRemoteAccess.error instanceof Error && startRemoteAccess.error.message) ||
		(regenerate.error instanceof Error && regenerate.error.message) ||
		(disable.error instanceof Error && disable.error.message) ||
		(setSecure.error instanceof Error && setSecure.error.message) ||
		(setBrowserRemoteAccess.error instanceof Error && setBrowserRemoteAccess.error.message) ||
		(pairingCodeFailed && pairing.error instanceof Error && pairing.error.message) ||
		stayAwake.error ||
		linkError ||
		null;

	const turnOff = () => {
		clearActionErrors();
		setOptimisticEnabled(false);
		disable.mutate(undefined, {
			onSuccess: () => reportToggle(false, "succeeded"),
			onError: () => reportToggle(false, "failed"),
		});
	};

	// Each return is one or more direct children of the settings card: the
	// pairing is a content row, keep-awake a SettingsRow, divided by the card.
	// Loading keeps the pairing layout, and Keep awake in its last-known state,
	// so the card does not jump from one short row to the full block when the
	// status lands. Settings prefetches the status, so this is a cold start only.
	if (query.isLoading) {
		const lastKeepAwake = readLastKeepAwake();
		return (
			<>
				<PairingLayout panel={<PairingPanel code={<QrPlaceholder value={placeholderQrValue()} />} />}>
					<ScanIntro />
					<p className="sr-only" role="status">
						{t("mobile.checkingStatus")}
					</p>
				</PairingLayout>
				{lastKeepAwake?.supported && <KeepAwakeRow keepAwake={lastKeepAwake} disabled />}
			</>
		);
	}
	if (query.isError) {
		return (
			<p className="settings-content-row text-xs text-error">
				{query.error instanceof Error ? query.error.message : t("mobile.loadFailed")}
			</p>
		);
	}
	if (!status) return null;

	const showRealQR =
		enabled &&
		!secureBlocked &&
		pairingCode !== "" &&
		qrIsReady({ enabled, endpoints: status?.endpoints, tunnel: status?.tunnel });
	// Computed once so the rendered v2 QR and its data attribute cannot drift.
	const qrValue = showRealQR
		? qrValueFor({
				hostId: status?.hostId ?? "",
				host: activeHost,
				platform: "",
				password: pairingCode,
				endpoints: status?.endpoints ?? [],
			})
		: null;
	const unreachable = enabled && !qrValue && noEndpointAvailable;
	const remoteAccessOn = qrValue !== null && (status.endpoints?.some((e) => e.kind === "tunnel") ?? false);

	// One object throughout: the blurred placeholder sits at the back, the real
	// code crossfades in over it (and over the previous code on a change), and
	// the overlay says what is happening while there is no code.
	const code = (
		<QrPlaceholder value={placeholderQrValue({ ...status, host: activeHost || status.host })}>
			<PairingQr value={qrValue} size={QR_CODE_SIZE} animate={animateQr} />
			{!enabled ? (
				<div className="absolute inset-0 flex items-center justify-center">
					<Button
						type="button"
						variant="primary"
						onClick={startBridge}
						disabled={busy || enabled}
					>
						{t("mobile.generate")}
					</Button>
				</div>
			) : pairingCodeFailed ? (
				<div className="absolute inset-0 flex items-center justify-center">
					<Button type="button" variant="primary" data-testid="mobile-pairing-code-retry" onClick={() => void pairing.refetch()}>
						{t("mobile.generate")}
					</Button>
				</div>
			) : !qrValue && !unreachable ? (
				<div
					className="absolute inset-0 flex items-center justify-center"
					data-testid="mobile-pairing-preparing"
					role="status"
					aria-label={t("mobile.checkingStatus")}
				>
					<span className="flex h-(--size-settings-action-height) items-center rounded-(--radius-settings-action) bg-(--color-bg-secondary) px-3 text-settings-muted shadow-lg">
						<Loader2 className="size-icon-md animate-spin" aria-hidden="true" />
					</span>
				</div>
			) : null}
		</QrPlaceholder>
	);
	// "Remote access on" under the code once it carries the internet address.
	// While that address is still starting nothing is said: the code already
	// works on this network and gains the address by itself. A tunnel that
	// failed is a warning, stated in the details column.
	const panel = (
		<PairingPanel
			code={code}
			note={
				qrValue && tailscaleLink ? (
					<p
						className="flex items-center justify-center gap-1.5 text-xs leading-5 text-settings-muted"
						data-testid="mobile-through-tailscale"
						role="status"
					>
						<Network className="size-icon-sm shrink-0" aria-hidden="true" />
						{t("mobile.throughTailscale", "Through Tailscale")}
					</p>
				) : remoteAccessOn ? (
					<div
						className="flex flex-col items-center text-center text-xs leading-5 text-settings-muted"
						data-testid="mobile-remote-access-on"
						role="status"
					>
						<p className="flex items-center gap-1.5">
							<Globe className="size-icon-sm shrink-0" aria-hidden="true" />
							{t("mobile.remoteAccessOn", "Remote access on")}
						</p>
					</div>
				) : null
			}
		/>
	);

	return (
		<>
			<PairingLayout panel={panel}>
				{/* No connection picker (see modeOptions above): one v2 code carries
				    every advertised endpoint — LAN, Tailscale and tunnel — and the
				    phone races them, so the mode never changed what a scan produces.
				    TLS keys off the tailnet address, not this control. */}
				<ScanIntro />

				{qrValue && (
					<dl className="mt-5 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-6 gap-y-1 text-control leading-6">
						<dt className="text-settings-muted">{t("mobile.address")}</dt>
						<dd className="flex min-w-0 items-center">
							<span className="min-w-0 truncate font-mono text-settings-label" data-testid="mobile-pairing-address">
								{tailscaleLink || `${activeHost}:${activePort}`}
							</span>
							{tailscaleLink && (
								<Button
									type="button"
									variant="quiet"
									size="icon-xs"
									className="ml-2 shrink-0"
									aria-label={copied === "address" ? t("mobile.addressCopied", "Address copied") : t("mobile.copyAddress", "Copy address")}
									onClick={() => void copy("address")}
								>
									{copied === "address" ? <Check className="size-icon-sm" aria-hidden="true" /> : <Copy className="size-icon-sm" aria-hidden="true" />}
								</Button>
							)}
						</dd>
						<dt className="text-settings-muted">{t("mobile.pairingCode")}</dt>
						<dd className="flex min-w-0 items-center">
							<span className="min-w-0 truncate font-mono text-settings-label" data-testid="mobile-pairing-code">{pairingCode}</span>
							<span className="ml-2 flex shrink-0 items-center">
								<Button
									type="button"
									variant="quiet"
									size="icon-xs"
									aria-label={copied === "code" ? t("mobile.pairingCodeCopied") : t("mobile.copyPairingCode")}
									onClick={() => void copy("code")}
								>
									{copied === "code" ? <Check className="size-icon-sm" aria-hidden="true" /> : <Copy className="size-icon-sm" aria-hidden="true" />}
								</Button>
								<Tooltip>
									<TooltipTrigger asChild>
										{/* Span so the tooltip still opens while the button is disabled. */}
										<span className="inline-flex">
											<Button
												type="button"
												variant="quiet"
												size="icon-xs"
												aria-label={t("mobile.regenerate")}
												disabled={busy}
												onClick={() => {
													clearActionErrors();
													setAnimateQr(true);
													regenerate.mutate();
												}}
											>
												{regenerate.isPending ? (
													<Loader2 className="size-icon-sm animate-spin" aria-hidden="true" />
												) : (
													<RotateCcw className="size-icon-sm" aria-hidden="true" />
												)}
											</Button>
										</span>
									</TooltipTrigger>
									<TooltipContent side="bottom">{t("mobile.regenerate")}</TooltipContent>
								</Tooltip>
							</span>
						</dd>
						{/* The password works until it is rotated, so it stays hidden until
						    asked for. It is for an app from before pairing codes. */}
						{!status.requireDeviceCredentials && (
							<>
								<dt className="text-settings-muted">{t("mobile.password")}</dt>
								<dd className="flex min-w-0 items-center">
									<span className="min-w-0 truncate font-mono text-settings-label" data-testid="mobile-pairing-password">
										{passwordShown ? status.password : "•".repeat(status.password.length)}
									</span>
									<span className="ml-2 flex shrink-0 items-center">
										<Button
											type="button"
											variant="quiet"
											size="icon-xs"
											aria-label={passwordShown ? t("mobile.hidePassword") : t("mobile.showPassword")}
											aria-pressed={passwordShown}
											onClick={() => setPasswordShown((shown) => !shown)}
										>
											{passwordShown ? <EyeOff className="size-icon-sm" aria-hidden="true" /> : <Eye className="size-icon-sm" aria-hidden="true" />}
										</Button>
										<Button
											type="button"
											variant="quiet"
											size="icon-xs"
											aria-label={copied === "password" ? t("mobile.passwordCopied") : t("mobile.copyPassword")}
											onClick={() => void copy("password")}
										>
											{copied === "password" ? <Check className="size-icon-sm" aria-hidden="true" /> : <Copy className="size-icon-sm" aria-hidden="true" />}
										</Button>
									</span>
								</dd>
							</>
						)}
					</dl>
				)}

				{unreachable && (
					<p className="mt-5 flex items-start gap-1.5 text-control leading-5 text-warning">
						<TriangleAlert className="mt-0.75 size-icon-sm shrink-0" aria-hidden="true" />
						{mode === "tailscale" ? t("mobile.noTailscaleHost") : t("mobile.noPairingHost")}
					</p>
				)}

				{qrValue && localOnly === "failed" && (
					// A LAN-only code looks exactly like a full one, so say what it
					// cannot reach.
					<p
						className="mt-4 flex items-start gap-1.5 text-xs leading-5 text-settings-muted"
						data-testid="mobile-local-only"
						role="status"
					>
						{/* A tailnet address does reach this machine from elsewhere, once
						    both devices are on the tailnet; only the public tunnel is missing. */}
						{viaTailscale
							? t(
									"mobile.remoteAccessFailedTailscale",
									"No public tunnel — remote access couldn't start, so away from this network the code works only over Tailscale.",
								)
							: t(
									"mobile.remoteAccessFailed",
									"Works on this network only — remote access couldn't start, so this machine can't be reached from elsewhere.",
								)}
					</p>
				)}

				{qrValue && signInConfigured && !signedIn && !status.useTailscale && !status?.tunnel?.fixed && (
					<p className="mt-4 text-xs leading-5 text-settings-muted" data-testid="mobile-sign-in-hint" role="status">
						{t("mobile.signInForFixedAddress", "Sign in to Orchestrator to give this computer an address that stays the same after restarts.")}
					</p>
				)}

				{remoteAccessUnavailable && (
					// Stated rather than hidden: pairing still works on this network,
					// so this is a limitation of what the code can reach, not an
					// error. Without it the QR looks entirely normal and the user
					// discovers the gap only by being away from home.
					<div className="mt-4">
						{/* While the daemon downloads it, the row below says so instead. */}
						{!status.tunnel?.installing && (
							<p className="text-xs text-settings-muted" data-testid="mobile-remote-unavailable">
								{t(
									"mobile.remoteAccessUnavailable",
									"Works on this network only — cloudflared isn't installed, so this machine can't be reached from elsewhere.",
								)}
							</p>
						)}
						{/* Deliberately not enable(): that mints a fresh password, so
						    installing remote access would invalidate the phone the user
						    had already paired. This re-checks for the binary and starts
						    the connector, leaving the credential alone. */}
						<InstallCloudflared onInstalled={() => void startRemoteAccess.mutate()} />
					</div>
				)}
				{actionError && <p className="mt-3 text-xs text-error">{actionError}</p>}

			</PairingLayout>

			{/* The mobile connection's on and off, as one switch beside the code it makes. */}
			<SettingsRow icon={Smartphone} label={t("settings.connectMobile", "Connect mobile")} data-testid="mobile-connection">
				<Switch
					aria-label={t("settings.connectMobile", "Connect mobile")}
					disabled={busy}
					checked={enabled}
					onCheckedChange={(next) => (next ? startBridge() : turnOff())}
				/>
			</SettingsRow>

			{/* macOS wake ownership is independent of the mobile connection. */}
			{status.keepAwake?.supported && (
				<KeepAwakeRow
					keepAwake={{ ...status.keepAwake, enabled: stayAwake.on, lidClosed: stayAwake.lidOn }}
					disabled={busy || !stayAwake.supported}
					confirming={stayAwake.busy}
					onCheckedChange={(next) => {
						clearActionErrors();
						if (next) stayAwake.setLid(true);
						else stayAwake.set(false, true);
					}}
				/>
			)}
			<SettingsRow
				icon={MonitorSmartphone}
				label={t("mobile.browserRemote.label", "Allow live browser on mobile")}
				description={t("mobile.browserRemote.help", "Streams browser content and allows touch control from paired phones. This is separate from the mobile connection and is off by default.")}
				data-testid="mobile-browser-remote-access"
			>
				<Switch
					aria-label={t("mobile.browserRemote.label", "Allow live browser on mobile")}
					disabled={busy}
					checked={status.browserRemoteAccess ?? false}
					onCheckedChange={(next) => {
						clearActionErrors();
						setBrowserRemoteAccess.mutate(next);
					}}
				/>
			</SettingsRow>
		</>
	);
}

/** One mobile wake switch includes closed-lid mode on supported Macs.
 * Remembered status stays disabled until the daemon confirms it. */
function KeepAwakeRow({
	keepAwake,
	disabled = false,
	confirming = false,
	onCheckedChange,
}: {
	keepAwake: KeepAwakeStatus;
	disabled?: boolean;
	/** A wake request is in flight; the helper may not have acknowledged it yet. */
	confirming?: boolean;
	onCheckedChange?: (next: boolean) => void;
}) {
	const { t } = useTranslation();
	const lidUnavailable = !keepAwake.lidSupported && !keepAwake.lidClosed;
	// While a request is in flight the switch already shows it, so hide the
	// transient "starting" line. Once it settles, a lease that never armed
	// stays visible: closing the lid would otherwise sleep the Mac silently.
	const lidStarting = !keepAwake.lidActive && !lidUnavailable && (!keepAwake.lidReason || keepAwake.lidReason === "starting");
	const lidNeedsAttention =
		lidUnavailable ||
		(keepAwake.enabled && keepAwake.lidClosed && !(confirming && lidStarting)) ||
		keepAwake.lidReason === "recovery_failed" ||
		keepAwake.lidReason === "lease_failed" ||
		keepAwake.lidReason === "helper_upgrade_required";
	const status = keepAwake.lidActive && keepAwake.enabled
		? t("mobile.keepAwake.lidActive", "Closed-lid keep awake is armed.")
		: keepAwake.lidReason || lidUnavailable
			? t(`mobile.keepAwake.lidReason.${keepAwake.lidReason || "unsupported"}`, "Closed-lid keep awake is unavailable. Update or restart the Orchestrator desktop app to retry.")
			: t("mobile.keepAwake.lidIdle", "Closed-lid wake is starting.");
	const row = (
		<SettingsRow
			data-testid="mobile-keep-awake"
			icon={Coffee}
			label={t("mobile.keepAwake.label")}
			description={
				<>
					{t("mobile.keepAwake.combinedHelp")}
					<Tooltip>
						<TooltipTrigger asChild>
							<Pressable
								aria-label={t("mobile.keepAwake.details")}
								className="ml-1 inline-flex align-[calc(0.35em-7px)] text-settings-muted hover:text-foreground"
							>
								<Info className="size-icon-sm" aria-hidden="true" />
							</Pressable>
						</TooltipTrigger>
						<TooltipContent className="max-w-72">
							{t("mobile.keepAwake.lidHelp")}
							{keepAwake.lidReason === "isolated_data_dir" && <p className="mt-1">{t("mobile.keepAwake.lidReason.isolated_data_dir")}</p>}
						</TooltipContent>
					</Tooltip>
					{lidNeedsAttention && keepAwake.lidReason !== "isolated_data_dir" && (
						<span className="mt-1 block" role="status">{status}</span>
					)}
				</>
			}
		>
			<Switch
				aria-label={t("mobile.keepAwake.label")}
				checked={keepAwake.enabled && keepAwake.lidClosed === true}
				disabled={disabled || lidUnavailable}
				onCheckedChange={onCheckedChange}
			/>
		</SettingsRow>
	);
	// The alternative to keeping this Mac awake: run the agents in Orchestrator Cloud.
	return keepAwake.enabled && keepAwake.lidClosed === true ? (
		<>
			{row}
			<CloudSuggestionLidRow />
		</>
	) : (
		row
	);
}

/**
 * The pairing content row: details on the left, the code on the right.
 *
 * The code's offset from the card's top edge equals its offset from the right
 * edge (the row inset, 16px). The card already pads its block edges by
 * --space-1, so the row's own top padding is the inset minus that. Bottom
 * mirrors it: 16px to the divider above Keep awake, or to the card edge when
 * this row is the card's last child.
 */
function PairingLayout({ panel, children }: { panel: ReactNode; children: ReactNode }) {
	return (
		<div
			className="settings-content-row flex flex-col gap-6 pt-[calc(var(--settings-row-inset)-var(--space-1))] not-last:pb-(--settings-row-inset) last:pb-[calc(var(--settings-row-inset)-var(--space-1))] sm:flex-row"
			data-testid="mobile-pairing"
		>
			<div className="flex min-w-0 flex-1 flex-col">{children}</div>
			{panel}
		</div>
	);
}

/**
 * One instruction and where to get the app. The two stores are one compact
 * segmented control, a filled surface that stands out from the muted copy
 * around it; each segment shows its store's QR on hover or focus. Nothing here
 * changes once paired.
 */
function ScanIntro() {
	const { t } = useTranslation();
	return (
		<>
			<p className="text-sm leading-5 text-settings-label">{t("mobile.scanHint")}</p>
			<div className="mt-2 flex flex-wrap items-center gap-3 text-control leading-5">
				<span className="text-settings-muted">{t("mobile.getApp")}</span>
				<div className="inline-flex h-7 items-stretch divide-x divide-(--color-border-settings-input) overflow-hidden rounded-md bg-(--color-bg-settings-input)">
					{/* One QR glyph for the whole control: each store reveals its QR on hover. */}
					<span className="flex items-center px-2 text-settings-muted" aria-hidden="true">
						<QrCode className="size-icon-sm" />
					</span>
					{STORE_LINKS.map(({ key, Icon, url, labelKey, ariaKey, testId }) => (
						<Tooltip key={key}>
							<TooltipTrigger asChild>
								<Pressable
									className={STORE_SEGMENT_CLASS}
									aria-label={t(ariaKey)}
									onClick={() => void aoBridge.app.openExternal(url)}
								>
									<Icon className="size-icon-sm shrink-0" />
									{t(labelKey)}
								</Pressable>
							</TooltipTrigger>
							<TooltipContent side="bottom" className="p-2" data-testid={testId}>
								<div className="rounded-md bg-(--color-bg-settings-input) p-2">
									<QrCanvas value={url} size={STORE_QR_SIZE} showLogo={false} cache className="block" />
								</div>
							</TooltipContent>
						</Tooltip>
					))}
				</div>
			</div>
		</>
	);
}

/**
 * The code column: the pairing square and an optional note beneath it. Every
 * state, loading included, renders this same element with the code first, so
 * the note coming and going never changes the code's place in the tree. A
 * different wrapper would remount the code and drop PairingQr's crossfade.
 */
function PairingPanel({ code, note }: { code: ReactNode; note?: ReactNode }) {
	return (
		<div className="flex w-60 shrink-0 flex-col gap-1.5 self-start" data-testid="mobile-pairing-panel">
			{code}
			{note}
		</div>
	);
}

/**
 * The fixed 240px square every pairing state shares: a blurred decoy code
 * (dark on white, so Android can scan the real one that replaces it) with the
 * state's content layered over it.
 */
function QrPlaceholder({ value, children }: { value: string; children?: ReactNode }) {
	return (
		<div className="relative size-60 shrink-0 self-start overflow-hidden rounded-md bg-white">
			<div className="absolute inset-0 opacity-60 blur-[6px]" aria-hidden="true">
				<QrCanvas value={value} size={QR_CODE_SIZE} version={PAIRING_QR_VERSION} cache className="block" />
			</div>
			{children}
		</div>
	);
}
