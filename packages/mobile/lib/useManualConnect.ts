import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform } from "react-native";
import { loadAccount } from "./account";
import { ApiError, pingServer } from "./api";
import { DEFAULT_CONFIG, saveConfig, type ServerConfig } from "./config";
import { confirmAddresses } from "./confirmAddresses";
import { configForEndpoint } from "./connect";
import { manualAddressError, resolveManualAddress } from "./connectionFields";
import { classifyConnectionFailure, describeConnectionFailure, isLocalNetworkHost } from "./connectionError";
import { probeEndpoint, probeIdentity } from "./connectRuntime";
import { MACHINE_CHANGED, MachineSaveError } from "./environmentEditor";
import { haptics } from "./haptics";
import { findHost, renameHeldHost, saveHeldHost, saveHost, setActiveHost, type Host } from "./hosts";
import { isPairingSecret } from "./deviceToken";
import { pairThisDevice } from "./deviceTokenRuntime";
import { setLocalNetworkConfirmed } from "./localNetworkStore";
import { AccountManagedHostError, adoptManualConnection, DifferentMachineError, manualEndpoint, persistManualHostEdit } from "./manualConnect";
import { IncompatibleHostVersionError } from "./race";
import { isTimeoutError } from "./request";

export type ManualConnectProps = {
	/**
	 * A new pairing passes the connection it made (with the machine's id when
	 * it said one), for whatever follows a pairing; an edit passes nothing.
	 */
	onConnected: (connection?: ServerConfig) => void;
	/** Told when a connect or save starts and ends, so the route can hold its sheet. */
	onBusyChange?: (busy: boolean) => void;
	editingHost?: Host;
	editingEndpointIndex?: number;
	/** Back to the scanner this form was opened from, in place of the bar's back button. */
	onScanInstead?: () => void;
};

/**
 * Why the last connect failed, and the field it belongs to: a rejected
 * password is the password's problem, anything else the address's.
 */
export type ManualConnectFailure = {
	message: string;
	field: "host" | "password";
	showLocalNetworkHint: boolean;
};

/**
 * The manual connection form's state and its Connect (or Save) action. The
 * typing fallback behind the QR scanner, also reused to edit a pairing. The
 * legacy mux port is unused against the Go daemon, so it stays hidden.
 */
export function useManualConnect({ onConnected, onBusyChange, editingHost, editingEndpointIndex = 0 }: ManualConnectProps) {
	// New pairings start blank, the port too: an empty port follows the address
	// (443 for TLS, the Connect Mobile port otherwise). Editing preloads only the
	// pairing the user selected, and an unchanged address keeps how it connects.
	const saved = editingHost?.endpoints[editingEndpointIndex];
	const [cfg, setCfg] = useState<ServerConfig>(() => saved && editingHost
		? configForEndpoint(saved, editingHost.token, editingHost.id)
		: { ...DEFAULT_CONFIG, httpPort: "", password: editingHost?.token ?? "" });
	const [machineName, setMachineName] = useState(editingHost?.name ?? "");
	const [busy, setBusy] = useState(false);
	useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
	const [failure, setFailure] = useState<ManualConnectFailure | null>(null);

	// Editing a field clears the error shown against the form; the next connect says again.
	const setField = (key: "host" | "httpPort" | "password") => (value: string) => {
		setCfg((prev) => ({ ...prev, [key]: value }));
		setFailure(null);
	};
	async function connect() {
		const address = resolveManualAddress(cfg.host, cfg.httpPort, saved);
		if (!address.ok) return;
		setBusy(true);
		setFailure(null);
		const target = { ...cfg, host: address.host, httpPort: address.port, secure: address.secure };
		try {
			const accountId = (await loadAccount().catch(() => null))?.id;
			if (editingHost) {
				const written = (id: string | null) => { if (id === null) throw new MachineSaveError(MACHINE_CHANGED, "host"); };
				await persistManualHostEdit(editingHost, cfg, machineName, editingEndpointIndex, {
					probe: (endpoint) => probeEndpoint(endpoint, new AbortController().signal),
					ping: pingServer,
					saveHost: async (edited) => written(await saveHeldHost(editingHost, edited, accountId)),
					renameHost: async (_id, name) => written(await renameHeldHost(editingHost, name, accountId)),
					pair: (config) => pairThisDevice(config, { fresh: true }),
				});
				if (isLocalNetworkHost(target.host)) void setLocalNetworkConfirmed();
				haptics.success();
				onConnected();
				return;
			}
			// Identity is public; reject unsupported hosts before presenting a password.
			let hostId = "";
			try { hostId = await probeIdentity(target); }
			catch (error) {
				if (error instanceof IncompatibleHostVersionError) throw error;
				// Nothing answered at that address within the slow-link bound. The
				// pairing and password checks below go to the same address and would
				// each wait as long again, about half a minute in all, to end in the
				// same "reached nothing". An address that answered with an error (an
				// older daemon without /identity) still goes on to them.
				if (isTimeoutError(error)) throw error;
			}
			const known = hostId ? await findHost(hostId) : null;
			if (known && !(await confirmAddresses(known, [manualEndpoint(target)]))) return;
			// Verify BEFORE persisting. pingServer takes the config it is handed, so
			// nothing needs to be saved to test it — and saving first would leave
			// known-bad credentials on disk. The background poller retries every 8s,
			// and the daemon locks a device out for a minute after 5 failed auths,
			// so a persisted wrong password locks the user out on its own in ~40s,
			// with no further input from them.
			let connection = target;
			let fallbackToken: string | undefined;
			if (isPairingSecret(target.password)) {
				const paired = await pairThisDevice({ ...target, ...(hostId ? { hostId } : {}) }, { fresh: true });
				if (paired.kind === "paired") {
					connection = { ...target, password: paired.token };
					if (paired.credential === "password") fallbackToken = target.password;
				}
			}
			await pingServer(connection);
			// Reaching a LAN address proves iOS granted Local Network access, so a
			// later scan that reaches nothing can say so at once (localNetworkWait).
			if (isLocalNetworkHost(target.host)) void setLocalNetworkConfirmed();
			await saveConfig(connection);
			// Store it as a machine and select it. Writing only the legacy config
			// left resolution reconnecting the previously active machine on the
			// next launch, so a manual connection silently did not stick.
			await adoptManualConnection(connection, {
				identity: async () => hostId,
				saveHost,
				setActiveHost,
			}, machineName, fallbackToken, accountId);
			haptics.success();
			onConnected(hostId ? { ...connection, hostId } : connection);
		} catch (e) {
			haptics.warning();
			const failed = connectFailure(e, target, Boolean(editingHost));
			setFailure(failed);
			// The message lands in a footer or under a field, which a screen reader
			// doesn't read out by itself; queued so it follows the button coming back.
			AccessibilityInfo.announceForAccessibilityWithOptions(failed.message, { queue: true });
		} finally {
			setBusy(false);
		}
	}

	const address = resolveManualAddress(cfg.host, cfg.httpPort, saved);
	const canConnect = !!machineName.trim() && address.ok;
	const editing = !!editingHost;
	// What Connect is waiting for, said beside it: a disabled button alone does
	// not say a name is required. A bad port or address has its own error.
	const missing = [!machineName.trim() && "a name", !cfg.host.trim() && "a host"].filter(Boolean);
	const connectHint = missing.length ? `Add ${missing.join(" and ")} to ${editing ? "save" : "connect"}.` : undefined;
	return {
		cfg,
		setField,
		machineName,
		setMachineName,
		busy,
		failure,
		portError: manualAddressError(cfg.host, cfg.httpPort, saved),
		canConnect,
		connectHint,
		connect,
		editing,
		title: editing ? "Edit connection" : "Connect manually",
	};
}

/** Why a connect or save failed, in words, against the field it is about. */
function connectFailure(error: unknown, target: ServerConfig, editing: boolean): ManualConnectFailure {
	if (error instanceof DifferentMachineError || error instanceof AccountManagedHostError || error instanceof MachineSaveError) {
		return { message: error.message, field: "host", showLocalNetworkHint: false };
	}
	const status = error instanceof IncompatibleHostVersionError ? 426 : error instanceof ApiError ? error.status : undefined;
	const kind = classifyConnectionFailure(status);
	const copy = describeConnectionFailure(kind, {
		host: target.host,
		port: target.httpPort,
		platform: Platform.OS,
		secure: target.secure,
	});
	// The shared rejection copy is about a pairing the machine dropped ("It was
	// removed from that machine…"). Typed into a new pairing, the likelier cause
	// is a mistyped code, which is fixed by checking it, not by a new scan.
	const rejected = editing
		? "That code or password was rejected. Get a new code and try again."
		: "That code or password didn't match. Check it under Settings → Connect Mobile on your computer.";
	return {
		message: kind === "auth" ? rejected : copy.message,
		field: kind === "auth" ? "password" : "host",
		showLocalNetworkHint: copy.showLocalNetworkHint,
	};
}
