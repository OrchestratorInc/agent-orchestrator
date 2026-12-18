/**
 * The signed-in person's Cloud profile (GET /me/profile): the name and
 * picture Cloud shows for them, which they can change, and their email.
 * Changes write the answer straight into the cache, so the sidebar's account
 * menu and the Profile page show them at once.
 */

import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { CloudCpError, type CloudCpProfile } from "../lib/cloud-cp";
import { uploadProfileAvatar } from "../lib/cloud-profile";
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
		staleTime: 60_000,
		queryFn: async ({ signal }) => {
			try {
				return await client.getProfile({ signal });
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

	const rename = useCallback(
		async (displayName: string | null) => store(await client.updateProfile({ displayName })),
		[client, store],
	);
	const uploadAvatar = useCallback(
		async (file: Blob) => store(await uploadProfileAvatar(baseUrl, file, { account: userId })),
		[baseUrl, store, userId],
	);
	const removeAvatar = useCallback(async () => store(await client.deleteProfileAvatar()), [client, store]);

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
