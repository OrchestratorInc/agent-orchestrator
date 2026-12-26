import { loadAccount } from "./account";
import { ApiError, pingServer } from "./api";
import { classifyConnectionFailure, describeConnectionFailure } from "./connectionError";
import { resolveManualAddress } from "./connectionFields";
import { probeEndpoint } from "./connectRuntime";
import { forgetPairedHost, forgetServer } from "./disconnect";
import { MACHINE_CHANGED, MachineSaveError, type EnvironmentMachineDraft } from "./environmentEditor";
import { activeHostMetadata, currentHost, followHostId, loadHosts, renameHeldHost, saveHeldHost, updateHeldHostAppearance, type Host } from "./hosts";
import { machineAppearance } from "./machineAppearance";
import { AccountManagedHostError, DifferentMachineError, persistManualHostEdit } from "./manualConnect";
import { IncompatibleHostVersionError } from "./race";

/**
 * Saves the machine editor's draft: the name, the icon, and the edited route.
 * A changed route or password is checked against the machine before it is
 * stored (see persistManualHostEdit). Says whether the route changed, so the
 * caller can reconnect the default machine over the new one.
 *
 * The icon is written last and on its own: it is a phone-local write that can
 * fail without the machine being at fault, after a route was already saved.
 * Its failure comes back as `appearanceError` beside `routeChanged`, rather
 * than as a connection failure that would hide the saved route.
 */
export async function saveEnvironmentMachine(
	opened: Host,
	draft: EnvironmentMachineDraft,
	platform: string,
): Promise<{ routeChanged: boolean; appearanceError?: MachineSaveError }> {
	// Opened before it adopted an id: saving under the empty one would rename
	// nothing and store a second machine.
	const host = await currentHost(opened);
	if (!host) throw new MachineSaveError(MACHINE_CHANGED, "host");
	const name = draft.machineName.trim() === opened.name ? host.name : draft.machineName;
	const accountId = name === host.name ? undefined : (await loadAccount().catch(() => null))?.id;
	const before = host.endpoints[draft.endpointIndex];
	const appearanceChanged = machineAppearance(host).symbol !== draft.appearance.symbol;
	let after: Host["endpoints"][number] | undefined;
	// Written to the record the machine is when each write lands (it can adopt
	// an id during the checks below), and to no other machine.
	const written = (id: string | null) => { if (id === null) throw new MachineSaveError(MACHINE_CHANGED, "host"); };
	try {
		const saved = await persistManualHostEdit(host, draft.config, name, draft.endpointIndex, {
			probe: (endpoint) => probeEndpoint(endpoint, new AbortController().signal),
			ping: pingServer,
			saveHost: async (edited) => written(await saveHeldHost(host, edited, accountId)),
			renameHost: async (_id, typed) => written(await renameHeldHost(host, typed, accountId)),
		});
		after = saved.endpoints[draft.endpointIndex];
	} catch (error) {
		if (error instanceof MachineSaveError) throw error;
		if (error instanceof DifferentMachineError || error instanceof AccountManagedHostError) throw new MachineSaveError(error.message, "host");
		const status = error instanceof IncompatibleHostVersionError ? 426 : error instanceof ApiError ? error.status : undefined;
		const kind = classifyConnectionFailure(status);
		if (kind === "auth") throw new MachineSaveError("That code or password was rejected. Get a new code and try again.", "password");
		// Said against the port that was tried: an empty Port follows the address.
		const address = resolveManualAddress(draft.config.host, draft.config.httpPort, before);
		const tried = address.ok ? { port: address.port, secure: address.secure } : { port: draft.config.httpPort };
		const copy = describeConnectionFailure(kind, { host: address.ok ? address.host : draft.config.host, platform, ...tried });
		throw new MachineSaveError(copy.message, "host");
	}
	// Compared with what was saved: the typed address may have had no port, and
	// whether it speaks TLS is only known once it answered.
	const routeChanged = !before || !after || before.host !== after.host || before.port !== after.port ||
		before.secure !== after.secure || host.token !== draft.config.password;
	if (appearanceChanged) {
		let saved: string | null;
		try {
			saved = await updateHeldHostAppearance(host, draft.appearance);
		} catch {
			const message = routeChanged
				? "The connection was saved, but the icon couldn't be. Try Save again."
				: "The icon couldn't be saved. Try again.";
			return { routeChanged, appearanceError: new MachineSaveError(message, "host") };
		}
		written(saved);
	}
	return { routeChanged };
}

/** Forgetting a machine failed and its saved connection is still there. */
export class ForgetMachineError extends Error {
	readonly code: string = "FORGET_MACHINE_ERROR";
	constructor(message: string) {
		super(message);
		this.name = "ForgetMachineError";
	}
}

export type ForgottenMachine = {
	remaining: Host[];
	/** The default from here on, if any machine is left. */
	nextDefault: Host | undefined;
	wasDefault: boolean;
	/** What to tell the person, e.g. "A forgotten. B is now the default." */
	notice: string;
};

/**
 * Forgets one machine. `knownDefaultId` is the default the screen showed,
 * which account sync may have moved since, so the default is read from
 * storage; the machine asked for is forgotten either way.
 */
export async function forgetEnvironmentMachine(opened: Host, knownDefaultId: string | null): Promise<ForgottenMachine> {
	let selectedId = knownDefaultId;
	// Opened before it adopted an id: removing the empty one forgets nothing,
	// or forgets another machine saved without an id since.
	let host: Host;
	try {
		const current = await currentHost(opened);
		if (!current) throw new ForgetMachineError(MACHINE_CHANGED);
		host = current;
	} catch (error) {
		throw error instanceof ForgetMachineError ? error : new ForgetMachineError("The saved machines couldn't be read. Try again.");
	}
	try {
		selectedId = (await activeHostMetadata())?.id ?? null;
		if (selectedId === host.id) await forgetServer(host);
		else await forgetPairedHost(host);
	} catch {
		// A step can fail after the machine was removed: the list below decides.
	}
	let remaining: Host[];
	try {
		remaining = await loadHosts();
	} catch {
		throw new ForgetMachineError("The saved machines couldn't be read. Try again.");
	}
	// Still saved is never "forgotten", whether or not a step reported failing.
	// Followed again: it can adopt an id after it was looked up above, and the
	// removal then took the empty id while it stayed saved under the new one.
	const savedId = followHostId(host, remaining);
	if (savedId !== null && remaining.some((candidate) => candidate.id === savedId)) {
		throw new ForgetMachineError("This machine's saved connection couldn't be removed. Try again.");
	}
	const wasDefault = selectedId === host.id;
	// removeHost clears the selected pointer; loadHosts is recency-sorted,
	// matching activeHost's fallback without another keychain/network wait.
	const nextDefault = remaining.find((candidate) => candidate.id === selectedId) ?? remaining[0];
	return {
		remaining,
		nextDefault,
		wasDefault,
		notice: `${host.name} forgotten.${wasDefault && nextDefault ? ` ${nextDefault.name} is now the default.` : ""}`,
	};
}
