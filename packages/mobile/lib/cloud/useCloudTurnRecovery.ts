import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
	workerEpoch?: number;
	pick?: PendingAgentSwitch;
	resumeModel?: string;
	useSessionSettings?: boolean;
	start: (pick: PendingAgentSwitch, stillHeld: () => boolean) => Promise<void>;
	switching: boolean;
	switchFailed?: boolean;
	shareModel: () => Promise<void>;
	refresh: () => Promise<void>;
};

type Attempt = {
	scope: string;
	result?: Promise<void>;
	finish?: (harness?: string) => void;
	schedule?: Promise<void>;
	dispatched?: boolean;
};

export function useCloudTurnRecovery({ client, orgId, sessionId, limitedTurnId, heldAt, harness, workerEpoch, pick, resumeModel, useSessionSettings, start, switching, switchFailed, shareModel, refresh }: Recovery) {
	const account = catalogAccount();
	const scope = JSON.stringify([account, orgId, sessionId, limitedTurnId, heldAt]);
	const worker = useMemo(() => ({ harness, workerEpoch }), [harness, workerEpoch]);
	const currentWorker = useRef(worker);
	useLayoutEffect(() => { currentWorker.current = worker; }, [worker]);
	const active = useRef<Attempt | undefined>(undefined);
	const [waiting, setWaiting] = useState(false);
	useLayoutEffect(() => {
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
				if (worker !== currentWorker.current) throw new Error("The agent changed. Check the selection and try again.");
				if (switching) throw new AoError("CLOUD_SWITCH_PENDING", "Wait for the current switch to finish, then resume.");
				if (pick) {
					await start(pick, current);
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
				while (attempt.schedule) await attempt.schedule;
				if (!current()) return;
				if (!pick && worker !== currentWorker.current) throw new Error("The agent changed. Check the selection and try again.");
				attempt.dispatched = true;
				try {
					await client.resumeAgentUsageLimit(orgId, sessionId, turnId);
					await refresh();
				} finally {
					attempt.dispatched = false;
				}
			};
			attempt.result = run().finally(() => { attempt.result = undefined; attempt.finish = undefined; });
			return attempt.result;
		},
		setAutoResume: async (turnId, enabled) => {
			const attempt = active.current;
			if (attempt?.scope !== scope || account !== catalogAccount() || turnId !== limitedTurnId) return;
			if (attempt.dispatched) throw new AoError("CLOUD_RESUME_PENDING", "This turn is already resuming. Check the schedule after it finishes.");
			if (attempt.schedule) return attempt.schedule;
			attempt.schedule = client.setAgentUsageLimitAutoResume(orgId, sessionId, turnId, enabled)
				.then(() => refresh())
				.finally(() => { attempt.schedule = undefined; });
			await attempt.schedule;
		},
		accountLabel: () => undefined,
	} : null, [worker, account, client, limitedTurnId, orgId, pick, refresh, resumeModel, scope, sessionId, shareModel, start, switching, useSessionSettings]);
}
