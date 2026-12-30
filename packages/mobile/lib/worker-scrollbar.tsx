import type { useWorkerScrollbar as androidScrollbar } from "./worker-scrollbar.android";

export function useWorkerScrollbar(..._args: Parameters<typeof androidScrollbar>): { indicator: null; props: object; show?: () => void; hide?: () => void } {
	return { indicator: null, props: {} };
}
