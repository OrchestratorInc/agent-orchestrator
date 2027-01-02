import { fitHostLabel } from "../../../../packages/shared/hosts/host-label";
import { apiErrorException } from "./api-error-exception";
import { readAccountHostDirectory, saveAccountRemoteHost } from "./account-remote-hosts";
import { apiClient } from "./api-client";
import { aoBridge } from "./bridge";

const lastLabelKey = (cloudBaseUrl: string, accountId: string, hostId: string) => `ao.computerLabel.${cloudBaseUrl}.${accountId}.${hostId}`;

/** Keeps the name of a computer about to leave the account, for when that account lists it again. */
export function rememberComputerLabel(cloudBaseUrl: string, accountId: string, hostId: string, label: string): void {
	try { window.localStorage.setItem(lastLabelKey(cloudBaseUrl, accountId, hostId), label); } catch { /* The computer's own name is used instead. */ }
}

function rememberedComputerLabel(cloudBaseUrl: string, accountId: string, hostId: string): string {
	try { return window.localStorage.getItem(lastLabelKey(cloudBaseUrl, accountId, hostId)) ?? ""; } catch { return ""; }
}

let tokenChange: Promise<unknown> = Promise.resolve();
let signOuts = 0;

function changeAccountToken<T>(change: () => Promise<T>): Promise<T> {
	const next = tokenChange.then(change);
	tokenChange = next.catch(() => undefined);
	return next;
}

export function signOutWithoutLinking(unlinkAndSignOut: () => Promise<void>): Promise<void> {
	return changeAccountToken(async () => {
		await unlinkAndSignOut();
		signOuts++;
	});
}

/**
 * Links this computer to the signed-in AO account, so it appears on the
 * account's devices without a password. Without url it is done before the
 * tunnel starts: AO Cloud makes this computer's fixed address and lists it
 * there, so it never starts a quick tunnel only to replace it.
 *
 * Returns the host id the account now lists, and whether this call added it,
 * so a caller whose next step fails can take back only what it added. The
 * host id is "" when nothing was linked:
 * without url on an AO Cloud with no fixed addresses (Allow access links again
 * with the quick tunnel's url once it has one), or with ifListed when the
 * account does not list this computer. Both are decided before the machine
 * moves its account token here, which cuts off an account that had it.
 *
 * A listed computer keeps the name its account gave it, unless label renames
 * it, and its address unless url moves it. signal stops the link
 * before the token moves and before the listing is saved, so a sign-in that
 * changed meanwhile does not list the computer under another account.
 */
export async function linkThisComputer(
	cloudBaseUrl: string,
	accountId: string,
	hostId: string,
	password: string,
	options: { url?: string; label?: string; ifListed?: boolean; signal?: AbortSignal } = {},
): Promise<{ hostId: string; added: boolean }> {
	const startedAt = signOuts;
	const directory = await readAccountHostDirectory(cloudBaseUrl, accountId);
	const listedHost = directory.hosts.find((host) => host.hostId === hostId);
	const listed = listedHost !== undefined;
	if (options.url === undefined && !options.label && !directory.fixedAddresses) return { hostId: "", added: false };
	if (options.ifListed && !listed) return { hostId: "", added: false };
	const issued = await changeAccountToken(async () => {
		options.signal?.throwIfAborted();
		if (signOuts !== startedAt) throw new Error("The account signed out while this computer was linking.");
		return apiClient.POST("/api/v1/remote-host/account-token", {
			headers: { Authorization: `Bearer ${password}`, "X-AO-Account-ID": accountId },
		});
	});
	if (issued.error || !issued.data) {
		const err = apiErrorException(issued.error);
		if (issued.response?.status) {
			Object.assign(err, { status: issued.response.status });
		}
		throw err;
	}
	const label = fitHostLabel(options.label ?? listedHost?.label ?? "") || fitHostLabel(rememberedComputerLabel(cloudBaseUrl, accountId, hostId)) || fitHostLabel(await aoBridge.remotes.computerName());
	options.signal?.throwIfAborted();
	await saveAccountRemoteHost(cloudBaseUrl, accountId, {
		hostId: issued.data.hostId,
		label,
		url: options.url ?? (options.label ? listedHost?.url : undefined),
		token: issued.data.token,
		// AO Cloud then needs the machine's own signature on its requests. An
		// AO Cloud that does not say it takes host keys refuses the field.
		hostKey: directory.hostKeys ? issued.data.hostKey : undefined,
	});
	return { hostId: issued.data.hostId, added: !listed };
}
