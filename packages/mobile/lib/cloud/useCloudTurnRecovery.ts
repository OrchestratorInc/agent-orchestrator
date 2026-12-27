import { useEffect, useMemo, useRef, useState } from "react";
import { AoError } from "../../../shared/telemetry/ao-error";
import { cloudAgentLabel } from "./agents";
import { catalogAccount } from "./modelCatalog";
import type { PendingAgentSwitch } from "../agentSwitch";
import type { TurnRecovery } from "../chat/UsageLimitNotice";
import type { CloudClient } from "./client";

type Recovery = {
	client: Pick<CloudClient, "resumeAgentUsageLimit" | "setAgentUsageLimitAutoResume">;
	orgId?: string;
	sessionId: string;
	limitedTurnId?: string;
	heldAt?: string;
	harness: string;
	pick?: PendingAgentSwitch;
	resumeModel?: string;
	useSessionSettings?: boolean;
	start: (pick: PendingAgentSwitch) => Promise<void>;
	switching: boolean;
	switchFailed?: boolean;
	shareModel: () => Promise<void>;
	refresh: () => Promise<void>;
};

type Attempt = { scope: string; result?: Promise<void>; finish?: (harness?: string) => void };

export function useCloudTurnRecovery({ client, orgId, sessionId, limitedTurnId, heldAt, harness, pick, resumeModel, useSessionSettings, start, switching, switchFailed, shareModel, refresh }: Recovery) {
	const account = catalogAccount();
	const scope = JSON.stringify([account, orgId, sessionId, limitedTurnId, heldAt]);
	const active = useRef<Attempt | undefined>(undefined);
	const [waiting, setWaiting] = useState(false);
	useEffect(() => {
		active.current = { scope };
		return () => {
			active.current?.finish?.();
			active.current = undefined;
		};
	}, [scope]);
	// The screen already follows the switch through its confirming session read.
	useEffect(() => {
		if (!waiting || (switching && !switchFailed)) return;
		active.current?.finish?.(switchFailed ? undefined : harness);
		setWaiting(false);
	}, [harness, switchFailed, switching, waiting]);

	return useMemo<Pick<TurnRecovery, "limitedTurnId" | "resumeOn" | "useSessionSettings" | "resume" | "setAutoResume" | "accountLabel"> | null>(() => orgId ? {
		limitedTurnId,
		resumeOn: pick ? cloudAgentLabel(pick.harness) : resumeModel,
		useSessionSettings: !pick && useSessionSettings,
		resume: (turnId) => {
			const attempt = active.current;
			if (attempt?.scope !== scope || account !== catalogAccount() || turnId !== limitedTurnId) return Promise.resolve();
			if (attempt.result) return attempt.result;
			const current = () => active.current === attempt && account === catalogAccount();
			const run = async () => {
				if (switching) throw new AoError("CLOUD_SWITCH_PENDING", "Wait for the current switch to finish, then resume.");
				if (pick) {
					await start(pick);
					if (!current()) return;
					const target = await new Promise<string | undefined>((resolve) => {
						attempt.finish = resolve;
						setWaiting(true);
					});
					if (!current()) return;
					if (target !== pick.harness) throw new AoError("CLOUD_AGENT_SWITCH_FAILED", "Couldn’t confirm the new agent. The turn is still paused.");
				} else {
					await shareModel();
				}
				if (!current()) return;
				await client.resumeAgentUsageLimit(orgId, sessionId, turnId);
				await refresh();
			};
			attempt.result = run().finally(() => { attempt.result = undefined; attempt.finish = undefined; });
			return attempt.result;
		},
		setAutoResume: async (turnId, enabled) => {
			if (active.current?.scope !== scope || account !== catalogAccount() || turnId !== limitedTurnId) return;
			await client.setAgentUsageLimitAutoResume(orgId, sessionId, turnId, enabled);
			await refresh();
		},
		accountLabel: () => undefined,
	} : null, [account, client, limitedTurnId, orgId, pick, refresh, resumeModel, scope, sessionId, shareModel, start, switching, useSessionSettings]);
}
