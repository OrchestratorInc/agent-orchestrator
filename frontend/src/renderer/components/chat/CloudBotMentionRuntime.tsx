import { useQuery } from "@tanstack/react-query";
import { useCloudCp } from "../../hooks/useCloudCp";
import { cloudBotMentionsQueryKey, followCloudMentions } from "../../lib/cloud-bot-mentions";

const FOLLOW_MS = 3_000;
const FOLLOW_SLOW_MS = 15_000;
const SLOW_AFTER_MS = 10 * 60_000;

export function CloudBotMentionRuntime() {
	const { client, ready, baseUrl, userId } = useCloudCp();
	useQuery({
		queryKey: [...cloudBotMentionsQueryKey, baseUrl, userId],
		enabled: ready,
		staleTime: 0,
		queryFn: () => followCloudMentions(client),
		refetchIntervalInBackground: true,
		refetchInterval: ({ state }) => {
			if (state.status === "error") return FOLLOW_SLOW_MS;
			if (!state.data?.length) return false;
			return state.data.some((mention) => Date.now() - Date.parse(mention.createdAt) < SLOW_AFTER_MS) ? FOLLOW_MS : FOLLOW_SLOW_MS;
		},
	});
	return null;
}
