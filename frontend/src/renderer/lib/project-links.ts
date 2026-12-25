import { create } from "zustand";
import { readAccountHostDirectory, saveSyncOnlyHost } from "./account-remote-hosts";
import { apiClient } from "./api-client";
import { apiErrorException } from "./api-error-exception";
import { aoBridge } from "./bridge";
import type { CloudCpClient } from "./cloud-cp";
import { fitLabel } from "./link-this-computer";

/**
 * A project of this computer that should sync with one in Cloud, and with its
 * project on a remote host when `host` names one. cloudProjectId is empty
 * while the orchestrator has no place in Cloud yet: the sync goes through one.
 */
export type WantedLink = { projectId: string; cloudProjectId: string; orgId: string; accountId: string; host?: { hostId: string; projectId: string } };

const STORAGE_KEY = "ao.projectLinks.wanted.v1";
const wantedKey = (link: WantedLink) => `${link.projectId}\0${link.host ? `${link.host.hostId}\0${link.host.projectId}` : link.cloudProjectId}`;

function readWanted(): WantedLink[] {
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
		return Array.isArray(saved)
			? saved.filter((item): item is WantedLink => ["projectId", "cloudProjectId", "orgId", "accountId"].every((field) => typeof (item as Record<string, unknown> | null)?.[field] === "string"))
			: [];
	} catch {
		return [];
	}
}

function save(wanted: readonly WantedLink[]) {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(wanted));
	} catch {
		// Kept for this run only.
	}
}

/**
 * Links asked for by what the person did (a worker sent to Cloud, a move), kept
 * past a quit until they are made. Projects with the same orchestrator id need
 * no entry: they are linked whenever both are seen.
 */
export const useWantedLinks = create<{ wanted: readonly WantedLink[]; want: (link: WantedLink) => void; settle: (link: WantedLink) => void }>((set, get) => ({
	wanted: readWanted(),
	want: (link) => {
		if (get().wanted.some((other) => wantedKey(other) === wantedKey(link))) return;
		const wanted = [...get().wanted, link];
		save(wanted);
		set({ wanted });
	},
	settle: (link) => {
		const wanted = get().wanted.filter((other) => wantedKey(other) !== wantedKey(link));
		if (wanted.length === get().wanted.length) return;
		save(wanted);
		set({ wanted });
	},
}));

const linking = new Map<string, Promise<void>>();

/**
 * Joins a project of this computer to its Cloud project, so workers, messages
 * and reports reach each other: this computer gets a credential of the account
 * (remote access stays as it is, off included), Cloud lists the computer for
 * syncing only, and the two projects are linked. Every step can run again. A
 * second ask for a link that is being made waits for that one.
 */
export function linkProject(cloud: Pick<CloudCpClient, "linkProjectComputer">, cloudBaseUrl: string, link: WantedLink): Promise<void> {
	const key = wantedKey(link);
	const running = linking.get(key);
	if (running) return running;
	const made = makeLink(cloud, cloudBaseUrl, link).finally(() => linking.delete(key));
	linking.set(key, made);
	return made;
}

async function makeLink(cloud: Pick<CloudCpClient, "linkProjectComputer">, cloudBaseUrl: string, link: WantedLink): Promise<void> {
	const connected = await apiClient.POST("/api/v1/linked-projects/connect", { body: { accountId: link.accountId } });
	if (connected.error || !connected.data) throw statusError(connected.error, connected.response?.status);
	const { hostId, token, hostKey } = connected.data;
	// A computer the account already lists keeps its name and address there.
	const listed = (await readAccountHostDirectory(cloudBaseUrl)).hosts.find((host) => host.hostId === hostId);
	const label = fitLabel(listed?.label ?? "") || fitLabel(await aoBridge.remotes.computerName());
	await saveSyncOnlyHost(cloudBaseUrl, { hostId, label, token, hostKey });
	await cloud.linkProjectComputer(link.orgId, link.cloudProjectId, hostId, { localProjectId: link.projectId, ownWorkers: true });
	if (link.host) await cloud.linkProjectComputer(link.orgId, link.cloudProjectId, link.host.hostId, { localProjectId: link.host.projectId, ownWorkers: true });
	await nudgeProjectSync();
}

function statusError(error: unknown, status: number | undefined) {
	return Object.assign(apiErrorException(error), status ? { status } : {});
}

let nudging: Promise<unknown> | undefined;
let nudgeAgain = false;

/** Tells this computer that something changed in Cloud, so it syncs now. Calls while one runs become one more after it. */
export async function nudgeProjectSync(): Promise<void> {
	if (nudging) {
		nudgeAgain = true;
		return;
	}
	nudging = apiClient.POST("/api/v1/projects/sync-nudge").catch(() => undefined);
	await nudging;
	nudging = undefined;
	if (!nudgeAgain) return;
	nudgeAgain = false;
	await nudgeProjectSync();
}
