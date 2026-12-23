import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { sleepWithAbort } from "../components/CloudProjectSetup";
import { aoBridge } from "../lib/bridge";
import { CloudCpError, type CloudCpGitHubUserConnection } from "../lib/cloud-cp";
import { describeCloudError, type CloudErrorCopy } from "../lib/cloud-error-copy";
import { useCloudCp } from "./useCloudCp";

function missingRoute(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 404 || error.status === 405 || error.status === 501);
}

export function useCloudGitHubAccount() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { client, baseUrl, userId } = useCloudCp();
	const queryKey = ["cloud-github-user", baseUrl, userId] as const;
	const [connecting, setConnecting] = useState(false);
	const [connectError, setConnectError] = useState<CloudErrorCopy | null>(null);
	const connectAbortRef = useRef<AbortController | null>(null);
	useEffect(() => () => connectAbortRef.current?.abort(), []);

	const query = useQuery(queryOptions<CloudCpGitHubUserConnection | null>({
		queryKey,
		staleTime: 0,
		refetchOnMount: "always",
		retry: false,
		queryFn: async ({ signal }) => {
			try {
				return await client.getGitHubUser({ signal });
			} catch (error) {
				if (missingRoute(error)) return null;
				throw error;
			}
		},
	}));

	const accountChanged = async (connection: CloudCpGitHubUserConnection) => {
		await queryClient.cancelQueries({ queryKey });
		queryClient.setQueryData<CloudCpGitHubUserConnection | null>(queryKey, connection);
		void queryClient.invalidateQueries({ queryKey: ["cloud-github-installations"] });
		void queryClient.invalidateQueries({ queryKey: ["cloud-github-app-repos"] });
	};

	const connect = async () => {
		connectAbortRef.current?.abort();
		const abort = new AbortController();
		connectAbortRef.current = abort;
		setConnecting(true);
		setConnectError(null);
		try {
			const { authorizeUrl } = await client.startGitHubUserAuthorization({ signal: abort.signal });
			if (abort.signal.aborted) return;
			await aoBridge.app.openExternal(authorizeUrl);
			const deadline = Date.now() + 5 * 60_000;
			for (;;) {
				await sleepWithAbort(2500, abort.signal);
				if (Date.now() > deadline) {
					setConnectError({ summary: t("profile.connectors.connectTimeout"), retryable: true });
					return;
				}
				let connection: CloudCpGitHubUserConnection;
				try {
					connection = await client.getGitHubUser({ signal: abort.signal });
				} catch (error) {
					if (abort.signal.aborted || (error instanceof CloudCpError && error.status === 401)) throw error;
					continue;
				}
				if (abort.signal.aborted) return;
				if (connection.connected) {
					await accountChanged(connection);
					return;
				}
			}
		} catch (error) {
			if (!abort.signal.aborted) setConnectError(describeCloudError(error, t, t("profile.connectors.connectFailed")));
		} finally {
			if (connectAbortRef.current === abort) {
				connectAbortRef.current = null;
				setConnecting(false);
			}
		}
	};

	const cancelConnect = () => {
		connectAbortRef.current?.abort();
		connectAbortRef.current = null;
		setConnecting(false);
		void query.refetch();
	};

	const disconnect = async () => {
		await client.disconnectGitHubUser();
		await accountChanged({ connected: false, installations: [] });
	};

	return {
		/** null from a control plane without GitHub accounts; undefined while loading or failed. */
		connection: query.data,
		loading: query.isFetching,
		loadError: query.error,
		refetch: () => void query.refetch(),
		connecting,
		connectError,
		connect,
		cancelConnect,
		disconnect,
	};
}

/** Projects that stop working once the person disconnects; null from a control plane that can't say. */
export function useGitHubDisconnectImpact(open: boolean) {
	const { client, baseUrl, userId } = useCloudCp();
	return useQuery({
		queryKey: ["cloud-github-disconnect-impact", baseUrl, userId],
		enabled: open,
		staleTime: 0,
		retry: false,
		queryFn: async ({ signal }) => {
			try {
				return (await client.getGitHubUserDisconnectImpact({ signal })).projects;
			} catch (error) {
				if (missingRoute(error)) return null;
				throw error;
			}
		},
	});
}
