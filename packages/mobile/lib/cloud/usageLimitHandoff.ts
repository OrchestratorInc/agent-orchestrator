import { useCallback, useEffect, useRef, useState } from "react";
import { haptics } from "../haptics";
import { cloudAgentLabel } from "./agents";
import type { CloudClient } from "./client";
import { cloudErrorMessage } from "./errors";
import type { CloudUsageLimitHandoff } from "./types";

/** Without `userId` (signed out, or a control plane without the setting) nothing is read. */
export function useUsageLimitHandoff(client: CloudClient, userId: string | undefined) {
	const [setting, setSetting] = useState<CloudUsageLimitHandoff>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string>();
	// Replaced by a read, a change and another person signing in: an answer asked for before is dropped.
	const latest = useRef({});
	const saving = useRef(false);
	useEffect(() => {
		setSetting(undefined);
		setPending(false);
		setError(undefined);
		return () => {
			latest.current = {};
			saving.current = false;
		};
	}, [userId]);

	const load = useCallback(async () => {
		if (!userId || saving.current) return;
		const asked = (latest.current = {});
		const saved = await client.getUsageLimitHandoff().catch(() => undefined);
		if (saved && latest.current === asked) setSetting(saved);
	}, [client, userId]);

	const change = useCallback(async (next: Parameters<CloudClient["setUsageLimitHandoff"]>[0]) => {
		const own = {};
		latest.current = own;
		saving.current = true;
		setPending(true);
		setError(undefined);
		try {
			const saved = await client.setUsageLimitHandoff(next);
			if (latest.current === own) setSetting(saved);
		} catch (cause) {
			if (latest.current === own) {
				haptics.error();
				setError(cloudErrorMessage(cause));
			}
		} finally {
			if (latest.current === own) {
				saving.current = false;
				setPending(false);
			}
		}
	}, [client]);
	return { setting, pending, error, load, change };
}

type FallbackAgentRow = { agent: string; label: string; chosen: boolean };

export function fallbackAgentRows({ fallbackAgents, agents }: CloudUsageLimitHandoff): FallbackAgentRow[] {
	const row = (agent: string, position?: number): FallbackAgentRow => {
		const unavailable = agents.find((entry) => entry.agent === agent)?.unavailable;
		const name = position === undefined ? cloudAgentLabel(agent) : `${position}. ${cloudAgentLabel(agent)}`;
		return { agent, chosen: position !== undefined, label: unavailable ? `${name} (${unavailable === "api_key_only" ? "only an API key" : "signed out"})` : name };
	};
	return [
		...fallbackAgents.map((agent, index) => row(agent, index + 1)),
		...agents.filter(({ agent }) => !fallbackAgents.includes(agent)).map(({ agent }) => row(agent)),
	];
}
