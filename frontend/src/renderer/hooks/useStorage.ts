import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";

export type StorageItem = components["schemas"]["StorageItem"];
type StorageResponse = components["schemas"]["StorageResponse"];

const storageQueryKey = ["storage"] as const;
const deleteKey = ["storage", "delete"] as const;
const MEASURING_POLL_MS = 2_000;

export const storageKey = (item: StorageItem) => `${item.kind}:${item.id}`;

/** What can be deleted to free disk space on this computer, and deleting it. */
export function useStorage() {
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey: storageQueryKey,
		queryFn: async ({ signal }) => {
			const { data, error } = await apiClient.GET("/api/v1/storage", { signal });
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		staleTime: 0,
		refetchInterval: (q) => (q.state.data?.measuring ? MEASURING_POLL_MS : false),
	});

	const { mutate } = useMutation({
		mutationKey: deleteKey,
		// One at a time, and on to the next when one fails.
		scope: { id: "storage-delete" },
		mutationFn: async ({ kind, id }: StorageItem) => {
			const { error } = await apiClient.POST("/api/v1/storage/delete", { body: { kind, id } });
			if (error) throw apiErrorException(error);
		},
		onSuccess: async (_data, item) => {
			// A read from before the delete must not bring the row back.
			await queryClient.cancelQueries({ queryKey: storageQueryKey });
			queryClient.setQueryData<StorageResponse>(storageQueryKey, (prev) => prev && { ...prev, items: prev.items.filter((other) => storageKey(other) !== storageKey(item)) });
		},
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: storageQueryKey });
		},
	});

	// Kept by the query client, so a delete still shows when the page is opened again.
	const deletes = useMutationState({
		filters: { mutationKey: deleteKey },
		select: ({ state }) => ({ key: storageKey(state.variables as StorageItem), status: state.status, error: state.error }),
	});
	const latest = new Map(deletes.map((entry) => [entry.key, entry]));
	const deleting = new Set<string>();
	const failed = new Map<string, string>();
	for (const { key, status, error } of latest.values()) {
		if (status === "pending") deleting.add(key);
		if (status === "error") failed.set(key, error?.message ?? "");
	}

	useEffect(() => {
		const cache = queryClient.getMutationCache();
		return () => {
			for (const mutation of cache.findAll({ mutationKey: deleteKey, status: "error" })) cache.remove(mutation);
		};
	}, [queryClient]);

	return {
		storage: query.data,
		isPending: query.isPending,
		refetch: () => void query.refetch(),
		remove: (items: StorageItem[]) => items.forEach((item) => mutate(item)),
		deleting,
		failed,
	};
}
