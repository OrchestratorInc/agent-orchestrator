/**
 * The signed-in person's Cloud profile (GET /me/profile): the name and
 * picture Cloud shows for them, which they can change, and their email.
 * Changes write the answer straight into the cache, so the sidebar's account
 * menu and the Profile page show them at once.
 */

import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { CloudCpError, type CloudCpProfile } from "../lib/cloud-cp";
import { removeProfileAvatar, updateProfileName, uploadProfileAvatar } from "../lib/cloud-profile";
import { useCloudCp } from "./useCloudCp";

export function cloudProfileQueryKey(baseUrl: string, userId: string) {
	return ["cloud-profile", baseUrl, userId] as const;
}

export interface CloudProfile {
	/** Cloud is on and the person is signed in to it. */
	expected: boolean;
	/** The profile; null from a control plane without profiles, undefined while loading or failed. */
	data: CloudCpProfile | null | undefined;
	isPending: boolean;
	error: unknown;
	refetch: () => void;
	/** Saves a name of their own; null follows the sign-in provider's name again. */
	rename: (displayName: string | null) => Promise<CloudCpProfile>;
	uploadAvatar: (file: Blob) => Promise<CloudCpProfile>;
	removeAvatar: () => Promise<CloudCpProfile>;
}

export function useCloudProfile(enabled = true): CloudProfile {
	const queryClient = useQueryClient();
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	const expected = enabled && ready && userId !== "";
	const key = cloudProfileQueryKey(baseUrl, userId);

	const query = useQuery(queryOptions<CloudCpProfile | null>({
		queryKey: key,
		enabled: expected,
		retry: false,
		// A control plane without profiles (null) is not asked again.
		staleTime: (query) => (query.state.data === null ? Infinity : 60_000),
		queryFn: async ({ signal }) => {
			try {
				const profile = await client.getProfile({ signal });
				// The read goes out with whichever account main holds; another
				// account's profile is never cached as this one's.
				if (profile.id !== userId) {
					throw new CloudCpError("You signed in to another Orchestrator Cloud account since this started.", { status: 409, code: "account_changed" });
				}
				return profile;
			} catch (error) {
				// A control plane that predates profiles has nothing to show.
				if (error instanceof CloudCpError && (error.status === 404 || error.status === 405 || error.status === 501)) return null;
				throw error;
			}
		},
	}));

	// Under the account that answered: one signed in since the change started
	// never sees it as its own.
	const store = useCallback((profile: CloudCpProfile) => {
		queryClient.setQueryData<CloudCpProfile | null>(cloudProfileQueryKey(baseUrl, profile.id), profile);
		return profile;
	}, [baseUrl, queryClient]);

	// One change at a time, so an older answer never replaces a newer one.
	const queue = useRef<Promise<unknown>>(Promise.resolve());
	const change = useCallback((send: () => Promise<CloudCpProfile>) => {
		const run = queue.current.catch(() => undefined).then(send).then(store);
		queue.current = run;
		return run;
	}, [store]);

	// Each is sent only while the account it was made for is signed in.
	const rename = useCallback(
		(displayName: string | null) => change(() => updateProfileName(baseUrl, displayName, { account: userId })),
		[baseUrl, change, userId],
	);
	const uploadAvatar = useCallback(
		(file: Blob) => change(() => uploadProfileAvatar(baseUrl, file, { account: userId })),
		[baseUrl, change, userId],
	);
	const removeAvatar = useCallback(
		() => change(() => removeProfileAvatar(baseUrl, { account: userId })),
		[baseUrl, change, userId],
	);

	const { refetch: refetchQuery } = query;
	const refetch = useCallback(() => { void refetchQuery(); }, [refetchQuery]);

	return {
		expected,
		data: query.data,
		isPending: expected && query.isPending,
		error: query.error ?? undefined,
		refetch,
		rename,
		uploadAvatar,
		removeAvatar,
	};
}

/** The first word of a name, for where a whole name is too much. */
export function firstName(name: string): string {
	const trimmed = name.trim();
	if (trimmed.includes("@")) return trimmed;
	return trimmed.split(/\s+/u)[0] ?? trimmed;
}
