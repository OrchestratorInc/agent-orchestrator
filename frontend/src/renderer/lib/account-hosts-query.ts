import { listAccountRemoteHosts } from "./account-remote-hosts";

/** The account's machines as Settings shows them: the cache never holds other hosts' tokens. */
export const accountHostsQuery = (baseUrl: string) => ({
	queryKey: ["account-remote-hosts", baseUrl] as const,
	queryFn: async () => (await listAccountRemoteHosts(baseUrl)).map(({ hostId, label, cloudAccess }) => ({ hostId, label, cloudAccess })),
});
