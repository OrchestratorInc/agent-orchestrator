import { useCallback, useEffect, useRef, useState } from "react";

type PickerCatalog<T> = {
	scope: string;
	phase: "loading" | "refreshing" | "ready" | "failed";
	catalog?: T;
	error?: string;
};

export function usePickerCatalog<T>(
	scope: string,
	read: (refresh: boolean, signal: AbortSignal) => Promise<T> | undefined,
	describe: (cause: unknown) => string,
	onRefreshError?: () => void,
) {
	const [state, setState] = useState<PickerCatalog<T>>();
	const active = useRef<{ controller: AbortController; refresh: boolean } | undefined>(undefined);
	const load = useCallback(async (refresh: boolean) => {
		if (refresh && active.current?.refresh) return;
		const controller = new AbortController();
		const result = read(refresh, controller.signal);
		if (!result) {
			setState((previous) => previous?.scope === scope && previous.phase === "refreshing"
				? { ...previous, phase: previous.catalog ? "ready" : "loading" } : previous);
			return;
		}
		active.current?.controller.abort();
		active.current = { controller, refresh };
		setState((previous) => ({
			scope, phase: refresh ? "refreshing" : "loading",
			catalog: previous?.scope === scope ? previous.catalog : undefined,
		}));
		try {
			const catalog = await result;
			if (!controller.signal.aborted) setState({ scope, phase: "ready", catalog });
		} catch (cause) {
			if (controller.signal.aborted) return;
			if (refresh) onRefreshError?.();
			const error = describe(cause);
			setState((previous) => ({ ...previous, scope, phase: "failed", error }));
		} finally {
			if (!controller.signal.aborted) active.current = undefined;
		}
	}, [describe, onRefreshError, read, scope]);
	const current = useRef<typeof load | undefined>(undefined);
	useEffect(() => {
		current.current = load;
		void load(false);
		return () => {
			current.current = undefined;
			active.current?.controller.abort();
			active.current = undefined;
		};
	}, [load]);
	const shown = state?.scope === scope ? state : undefined;
	return {
		catalog: shown?.catalog,
		error: shown?.error,
		loading: !shown || (shown.phase === "loading" && !shown.catalog),
		refreshing: shown?.phase === "refreshing",
		onRefresh: () => current.current === load ? load(true) : Promise.resolve(),
	};
}
