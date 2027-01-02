import { listAccountRemoteHosts } from "./account-remote-hosts";

/** The account's machines as Settings shows them: the cache never holds other hosts' tokens. */
export const accountHostsQuery = (baseUrl: string, accountId: string) => ({
	queryKey: ["account-remote-hosts", baseUrl, accountId] as const,
	queryFn: async () => (await listAccountRemoteHosts(baseUrl, accountId)).map(({ hostId, label, cloudAccess }) => ({ hostId, label, cloudAccess })),
});
