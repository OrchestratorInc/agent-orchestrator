import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { getSettings } from "../api";
import type { ServerConfig } from "../config";

const SETTINGS_RETRY_MS = 5_000;

export function useOrchestratorV2(config: ServerConfig | null | undefined, orchestrator: boolean, turns: number): boolean {
	const [v2, setV2] = useState(false);
	const [opened, setOpened] = useState(0);
	useEffect(() => {
		const subscription = AppState.addEventListener("change", (state) => state === "active" && setOpened((count) => count + 1));
		return () => subscription.remove();
	}, []);
	useEffect(() => {
		if (!orchestrator || !config) return;
		let live = true;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const read = () => getSettings(config).then((settings) => live && setV2(settings.orchestratorMode === "v2"), () => {
			if (live) retry = setTimeout(read, SETTINGS_RETRY_MS);
		});
		void read();
		return () => {
			live = false;
			clearTimeout(retry);
		};
	}, [config, orchestrator, turns, opened]);
	return v2;
}
