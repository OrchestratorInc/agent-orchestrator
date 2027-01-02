import { useQuery } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { appI18n } from "../i18n";
import { clientForSessionHost } from "../lib/host-clients";

/**
 * Turning a picked folder into a repo a project can add (`/api/v1/repo-setup`):
 * what it still needs, a preview of a fix, and the fix (Git, a first commit, a
 * new GitHub repository, the push).
 */

export type RepoCheck = components["schemas"]["ReposetupRepoCheck"];
export type RepoPlan = components["schemas"]["ReposetupRepoPlan"];
export type RepoSetupInput = components["schemas"]["ReposetupRepoSetupInput"];
export type RepoSetupResult = components["schemas"]["ReposetupRepoSetupResult"];
export type RepoSetupProgress = components["schemas"]["ReposetupRepoSetupProgress"];
/** One server-sent event of the streaming apply: progress, then the result or the error. */
type RepoSetupStreamEvent = { progress?: RepoSetupProgress; result?: RepoSetupResult; error?: components["schemas"]["APIError"] };

/** Codes of a refusal about the folder itself, as opposed to a transient failure. */
export function isRepoFolderRefusal(code: string | undefined): boolean {
	return /^(REPO_(FOLDER|SETUP)|BOT_(FOLDER|REPO))_/.test(code ?? "");
}

/**
 * Whether a picked folder can be added as it is: a Git repo with an origin.
 * One that isn't comes with its gaps and the ways to fix them; one that never
 * can (inside another repo, holding repos) is an error.
 */
/** Checks a folder on the daemon it lives on: this machine's, or a host's (hostId). */
export async function checkRepo(path: string, hostId?: string): Promise<RepoCheck> {
	const client = clientForSessionHost(hostId);
	const { data, error } = await client.POST("/api/v1/repo-setup/check", { body: { path } });
	if (error) throw error;
	if (hostId && data.check.gaps?.some((gap) => gap.id === "not_git")) {
		// Older hosts also report empty clones as not_git, but their read-only plan omits GitHub creation.
		await repoPlan(client, { path, option: "create_github", owner: "preview", name: "preview" });
	}
	return data.check;
}

async function repoPlan(client: ReturnType<typeof clientForSessionHost>, input: RepoSetupInput, signal?: AbortSignal) {
	const { data, error } = await client.POST("/api/v1/repo-setup/plan", { body: input, signal });
	if (error) throw error;
	if (input.option === "create_github" && !data.plan.steps?.includes("github_created")) {
		throw new AoError("REPO_SETUP_HOST_INCOMPATIBLE", appI18n.t("remote.hostIncompatible"));
	}
	return data.plan;
}

/** Previews a setup option for a folder (the first commit, what it leaves out). Changes nothing. */
export function useRepoPlan(input: RepoSetupInput, enabled: boolean, hostId?: string) {
	return useQuery({
		queryKey: ["repo-setup", "plan", hostId ?? "local", input] as const,
		queryFn: ({ signal }) => repoPlan(clientForSessionHost(hostId), input, signal),
		enabled,
		retry: false,
		placeholderData: (previous) => previous,
	});
}

/**
 * Runs a setup option and checks the folder again, calling `onProgress` as
 * each step starts and finishes. A daemon without the streaming route runs it
 * in one call, with no progress.
 */
export async function applyRepoSetup(
	input: RepoSetupInput,
	onProgress: (progress: RepoSetupProgress) => void,
	hostId?: string,
): Promise<RepoSetupResult> {
	const client = clientForSessionHost(hostId);
	if (hostId) await repoPlan(client, input);
	const { data: stream, error, response } = await client.POST("/api/v1/repo-setup/apply/stream", { body: input, parseAs: "stream" });
	if (!response || response.status === 404 || response.status === 405 || !(stream instanceof ReadableStream)) {
		if (error && response && response.status !== 404 && response.status !== 405) throw error;
		if (hostId) await repoPlan(client, input);
		const { data, error: applyError } = await client.POST("/api/v1/repo-setup/apply", { body: input });
		if (applyError) throw applyError;
		return data.result;
	}
	if (error) throw error;
	const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
	let buffered = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffered += value;
			let boundary = buffered.indexOf("\n\n");
			while (boundary >= 0) {
				const frame = buffered.slice(0, boundary);
				buffered = buffered.slice(boundary + 2);
				boundary = buffered.indexOf("\n\n");
				const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
				if (!data) continue;
				const event = JSON.parse(data) as RepoSetupStreamEvent;
				if (event.error) throw event.error;
				if (event.result) return event.result;
				if (event.progress) onProgress(event.progress);
			}
		}
	} finally {
		void reader.cancel().catch(() => undefined);
	}
	throw new AoError("REPO_SETUP_NO_RESULT", "The setup ended without a result");
}
